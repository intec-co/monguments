import { read } from './operation-read';
import { hasPermission } from './has-permission';
import { AdvancedPermission, MgCollectionProperties, MgLink, MgRequest, MgResult } from './types';
import { Link } from './db-link';
import { isInclusiveProjection, validateQueryFilter } from './query-validator';
import { errWithDiagnostic, logFromLink } from './logger';

function verifyPermissions(mongo: Link, singleLink: MgLink, collectionConf: MgCollectionProperties, collectionName: string, req: MgRequest): boolean {
	if (singleLink && singleLink.collection && singleLink.from && singleLink.to) {
		if (collectionConf.link && collectionConf.link[singleLink.collection]) {
			return true;
		}
	}
	logFromLink(
		mongo,
		{
			level: 'warn',
			collection: collectionName,
			operation: req.operation || 'read',
			user: req.user,
			message: `The collection ${collectionName} hasn't link to ${singleLink.collection}`
		},
		true
	);

	return false;
}

export function matchesHistoryPattern(key: string, pattern: string): boolean {
	if (!pattern) {
		return false;
	}
	const starIdx = pattern.indexOf('*');
	if (starIdx === -1) {
		return key === pattern;
	}
	const prefix = pattern.slice(0, starIdx);
	const suffix = pattern.slice(starIdx + 1);
	return key.length >= prefix.length + suffix.length && key.startsWith(prefix) && key.endsWith(suffix);
}

export function stripHistoryFields<T>(value: T, pattern: string): T {
	if (value === null || value === undefined || typeof value !== 'object') {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(item => stripHistoryFields(item, pattern)) as unknown as T;
	}
	if (value instanceof Date || Buffer.isBuffer(value) || value instanceof Uint8Array) {
		return value;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		return value;
	}
	const result: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
		if (matchesHistoryPattern(key, pattern)) {
			continue;
		}
		result[key] = stripHistoryFields(val, pattern);
	}
	return result as T;
}

function resolveHistoryPattern(conf?: MgCollectionProperties): string {
	return conf?.properties?.history || '*_h';
}

function applyHistoryExclusion<T>(mongo: Link, collection: string, data: T, req: MgRequest): T {
	if (data === null || data === undefined) {
		return data;
	}
	const rootConf = mongo.getCollectionProperties(collection);
	const rootPattern = resolveHistoryPattern(rootConf);
	const links = req.params?.link;

	if (req.params?.excludeHistory === true) {
		let cleaned = stripHistoryFields(data, rootPattern);
		if (Array.isArray(links)) {
			for (const singleLink of links) {
				const linkConf = mongo.getCollectionProperties(singleLink.collection);
				const linkPattern = resolveHistoryPattern(linkConf);
				if (linkPattern !== rootPattern) {
					cleaned = stripHistoryInField(cleaned, singleLink.to, linkPattern);
				}
			}
		}
		return cleaned;
	}

	if (Array.isArray(links)) {
		let cleaned = data;
		for (const singleLink of links) {
			if (singleLink.excludeHistory === true) {
				const linkConf = mongo.getCollectionProperties(singleLink.collection);
				const linkPattern = resolveHistoryPattern(linkConf);
				cleaned = stripHistoryInField(cleaned, singleLink.to, linkPattern);
			}
		}
		return cleaned;
	}

	return data;
}

function stripHistoryInField<T>(data: T, field: string, pattern: string): T {
	if (Array.isArray(data)) {
		return data.map(item => stripHistoryInField(item, field, pattern)) as unknown as T;
	}
	if (data && typeof data === 'object' && field in (data as Record<string, unknown>)) {
		const record = data as Record<string, unknown>;
		return {
			...record,
			[field]: stripHistoryFields(record[field], pattern)
		} as T;
	}
	return data;
}

function getProjection(collectionConf: MgCollectionProperties, collectionLink: string): any {
	if (!collectionConf.projections) {
		return;
	}
	const projectionIdx = parseInt(collectionConf.link?.[collectionLink], 10) || 0;
	return collectionConf.projections[projectionIdx] || collectionConf.projections[0];
}

function prepareLinkLookup(mongo: Link, collection: string, req: MgRequest): void {
	if (!req.params || !req.params.link || !Array.isArray(req.params.link)) {
		return;
	}

	const collectionConf = mongo.getCollectionProperties(collection);
	if (!collectionConf) {
		return;
	}

	const lookupStages: any[] = [];
	for (const singleLink of req.params.link) {
		if (verifyPermissions(mongo, singleLink, collectionConf, collection, req)) {
			const collectionLink = singleLink.collection;
			const collectionLinkConf = mongo.getCollectionProperties(collectionLink);
			if (collectionLinkConf) {
				if (collectionLinkConf.owner) {
					if (!collectionConf.owner) {
						logFromLink(
							mongo,
							{
								level: 'warn',
								collection,
								operation: req.operation || 'read',
								user: req.user,
								message: `The collection ${collection} hasn't owner for link to ${collectionLink}`
							},
							true
						);
						continue;
					}
					if (singleLink.from !== collectionConf.owner) {
						logFromLink(
							mongo,
							{
								level: 'warn',
								collection,
								operation: req.operation || 'read',
								user: req.user,
								message: `The link from '${singleLink.from}' doesn't match root collection ${collection} owner '${collectionConf.owner}'`
							},
							true
						);
						continue;
					}
				}

				const idColl = collectionLinkConf.id || '_id';
				const isVersionable = collectionLinkConf.versionable;
				const isLast = isVersionable ? collectionLinkConf.properties?.isLast : undefined;
				const serverProjection = getProjection(collectionLinkConf, collectionLink);
				const projection = serverProjection || singleLink.project;

				let targetForeignField: string = collectionLinkConf.owner || idColl;
				const extraConditions: Record<string, any> = {};
				if (singleLink.query) {
					const qStr = singleLink.query
						.replace(/:\s*"from"/g, ':"__FROM_VAL__"')
						.replace(/:\s*from\b/g, ':"__FROM_VAL__"');
					try {
						const raw = JSON.parse(qStr);
						for (const [k, v] of Object.entries(raw)) {
							if (v === '__FROM_VAL__' || v === '$$fromVal' || v === '$fromVal') {
								targetForeignField = k;
							} else {
								extraConditions[k] = v;
							}
						}
					} catch (e) {
						logFromLink(
							mongo,
							{
								level: 'warn',
								collection,
								operation: req.operation || 'read',
								user: req.user,
								message: 'catch in parse link query',
								err: e
							},
							true
						);
						continue;
					}
				}

				if (collectionLinkConf.owner && targetForeignField !== collectionLinkConf.owner) {
					logFromLink(
						mongo,
						{
							level: 'warn',
							collection,
							operation: req.operation || 'read',
							user: req.user,
							message: `The target query field '${targetForeignField}' doesn't match linked collection ${collectionLink} owner '${collectionLinkConf.owner}'`
						},
						true
					);
					continue;
				}

				if (Object.keys(extraConditions).length > 0) {
					const isFullSearch = collectionLinkConf.regexFullSearch === true;
					const validExtra = validateQueryFilter(extraConditions, 0, isFullSearch);
					if (!validExtra.valid) {
						logFromLink(
							mongo,
							{
								level: 'warn',
								collection,
								operation: req.operation || 'read',
								user: req.user,
								message: `Invalid extraConditions in link query for ${collectionLink}: ${validExtra.reason}`
							},
							true
						);
						continue;
					}
				}

				if (req.params && req.params.project && isInclusiveProjection(req.params.project)) {
					if (req.params.project[singleLink.to] === undefined) {
						req.params.project[singleLink.to] = 1;
					}
				}

				const asArray = singleLink.asArray === true;
				const hasCustomArrayOptions = asArray || singleLink.limit !== undefined || singleLink.sort !== undefined || singleLink.skip !== undefined;
				const hasExtraMatch = Boolean(singleLink.extraMatch && Object.keys(singleLink.extraMatch).length > 0);
				const hasLinkProject = Boolean(projection);
				const usePipeline = isVersionable || Object.keys(extraConditions).length > 0 || hasCustomArrayOptions || hasExtraMatch || hasLinkProject;

				if (usePipeline) {
					const letVars: Record<string, string> = { fromVal: `$${singleLink.from}` };
					let exprDoc: Record<string, any>;
					if (hasExtraMatch && singleLink.extraMatch) {
						const sortedEntries = Object.entries(singleLink.extraMatch).sort((a, b) => a[0].localeCompare(b[0]));
						const andConditions: Array<Record<string, any>> = [
							{ $eq: [`$${targetForeignField}`, '$$fromVal'] }
						];
						sortedEntries.forEach(([foreignField, rootField], idx) => {
							const varName = `extra_${idx}`;
							letVars[varName] = `$${rootField}`;
							andConditions.push({ $eq: [`$${foreignField}`, `$$${varName}`] });
						});
						exprDoc = { $and: andConditions };
					} else {
						exprDoc = { $eq: [`$${targetForeignField}`, '$$fromVal'] };
					}

					const matchDoc: Record<string, any> = {
						$expr: exprDoc,
						...(isLast ? { [isLast]: true } : {}),
						...extraConditions
					};
					const pipeline: any[] = [{ $match: matchDoc }];

					if (!asArray) {
						pipeline.push({ $limit: 1 });
					} else {
						if (singleLink.sort !== undefined) {
							pipeline.push({ $sort: singleLink.sort });
						}
						if (singleLink.skip !== undefined && singleLink.skip > 0) {
							pipeline.push({ $skip: singleLink.skip });
						}
						const maxLimit = collectionLinkConf.maxLimit || 1000;
						const effectiveLimit = (singleLink.limit !== undefined && singleLink.limit > 0)
							? Math.min(singleLink.limit, maxLimit)
							: maxLimit;
						pipeline.push({ $limit: effectiveLimit });
					}

					if (projection) {
						const projCopy = { ...projection };
						if (collectionLinkConf.id !== '_id' && projCopy._id === undefined) {
							projCopy._id = 0;
						}
						pipeline.push({ $project: projCopy });
					}

					lookupStages.push({
						$lookup: {
							from: collectionLink,
							let: letVars,
							pipeline,
							as: singleLink.to
						}
					});
				} else {
					lookupStages.push({
						$lookup: {
							from: collectionLink,
							localField: singleLink.from,
							foreignField: targetForeignField,
							as: singleLink.to
						}
					});
				}

				if (!asArray) {
					lookupStages.push({
						$addFields: {
							[singleLink.to]: { $arrayElemAt: [`$${singleLink.to}`, 0] }
						}
					});
				}
			}
		}
	}

	if (lookupStages.length > 0) {
		if (!req.params.lookup) {
			req.params.lookup = lookupStages;
		} else if (Array.isArray(req.params.lookup)) {
			req.params.lookup = [...req.params.lookup, ...lookupStages];
		} else {
			req.params.lookup = [req.params.lookup, ...lookupStages];
		}
	}
}

function checkRequest(
	mongo: Link,
	collection: string,
	req: MgRequest,
	permissions: string,
	advancedPermissions?: AdvancedPermission
): MgResult | null {
	const opName = req.operation || 'read';
	const permission = permissions.charAt(0);
	const collectionConf = mongo.getCollectionProperties(collection);
	if (!collectionConf) {
		return errWithDiagnostic(
			'Colección no configurada',
			`Collection '${collection}' does not exist in the Monguments collections configuration`,
			{ reason: 'collection_not_configured', collection, operation: opName }
		);
	}
	if (opName === 'readList' && (permission === 'o' || permission === 'O')) {
		return errWithDiagnostic(
			'No tiene permisos para esta operación',
			`Insufficient user permissions: 'readList' operation on collection '${collection}' requires read permission ('r' or 'R'), but user has permissions '${permissions}' (read: '${permission}')`,
			{
				reason: 'user_permission_denied',
				collection,
				operation: opName,
				permissions,
				requiredPermission: 'r|R'
			}
		);
	}
	const owner = collectionConf.owner;
	if (permission === 'r' || permission === 'o') {
		if (!owner) {
			return errWithDiagnostic(
				'No tiene permisos para esta operación',
				`Incomplete collection configuration: user has owner-scoped read permission ('${permission}', permissions: '${permissions}'), but collection '${collection}' does not have the 'owner' field configured`,
				{
					reason: 'collection_missing_owner',
					collection,
					operation: opName,
					permissions,
					requiredConfig: 'owner'
				}
			);
		}
		if (!req.data) {
			req.data = {};
		}
		if (req.data[owner] === undefined) {
			req.data[owner] = req.user;
		}
	}
	if (!hasPermission(permission, owner, req)) {
		if ((permission === 'r' || permission === 'o') && owner && req.data && req.data[owner] !== req.user) {
			return errWithDiagnostic(
				'No tiene permisos para esta operación',
				`Insufficient user permissions (owner mismatch): permission '${permission}' only allows querying own documents in collection '${collection}', but field '${owner}' in request (${req.data[owner]}) does not match current user (${req.user})`,
				{
					reason: 'owner_mismatch',
					collection,
					operation: opName,
					permissions,
					ownerField: owner,
					requestedOwner: req.data[owner],
					user: req.user
				}
			);
		}
		return errWithDiagnostic(
			'No tiene permisos para esta operación',
			`Insufficient user permissions: '${opName}' operation on collection '${collection}' requires read permission ('r' or 'R'${opName === 'readList' ? '' : ", 'o', or 'O'"}), but user has permissions '${permissions}' (read: '${permission}')`,
			{
				reason: 'user_permission_denied',
				collection,
				operation: opName,
				permissions,
				requiredPermission: opName === 'readList' ? 'r|R' : 'r|R|o|O'
			}
		);
	}

	const readAdv = advancedPermissions?.read;

	if (readAdv) {
		if (Array.isArray(readAdv) && readAdv.length > 0 && !readAdv.includes('*')) {
			const project: Record<string, number> = {};
			for (const field of readAdv) {
				if (typeof field === 'string' && field.trim().length > 0) {
					project[field.trim()] = 1;
				}
			}
			if (Object.keys(project).length > 0) {
				if (!req.params) {
					req.params = {};
				}
				req.params.project = project;
			}
		}
	} else if (collectionConf.projections) {
		const projectIdx = parseInt(permissions.charAt(2), 10) || 0;
		if (!req.params) {
			req.params = {};
		}
		req.params.project = collectionConf.projections[projectIdx] || collectionConf.projections[0];
	}
	return null;
}

export async function readDoc(
	mongo: Link,
	collection: string,
	req: MgRequest,
	permissions: string,
	advancedPermissions?: AdvancedPermission
): Promise<MgResult> {
	req.operation = 'read';
	const errorResult = checkRequest(mongo, collection, req, permissions, advancedPermissions);
	if (errorResult) {
		return errorResult;
	}
	prepareLinkLookup(mongo, collection, req);
	try {
		const cursor = read(mongo, collection, req, 'read');
		const doc = await cursor.next();
		if (!doc) {
			return { response: { msg: 'No se encontraron documentos' } };
		}
		return { data: applyHistoryExclusion(mongo, collection, doc, req) };
	} catch (err: any) {
		return { response: { error: err?.message || 'Error al leer documento' } };
	}
}

export async function readList(
	mongo: Link,
	collection: string,
	req: MgRequest,
	permissions: string,
	advancedPermissions?: AdvancedPermission
): Promise<MgResult> {
	req.operation = 'readList';
	const errorResult = checkRequest(mongo, collection, req, permissions, advancedPermissions);
	if (errorResult) {
		return errorResult;
	}
	prepareLinkLookup(mongo, collection, req);
	try {
		const cursor = read(mongo, collection, req, 'readList');
		const array = await cursor.toArray();
		if (!(array && array.length)) {
			return { response: { msg: 'No se encontraron documentos' } };
		}
		return { data: applyHistoryExclusion(mongo, collection, array, req) };
	} catch (err: any) {
		return { response: { error: err?.message || 'Error al leer documentos' } };
	}
}

