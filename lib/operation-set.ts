import { Collection } from 'mongodb';
import { Link } from './db-link';
import { MgCollectionProperties, MgRequest, MgResult } from './types';
import {
	calculateBsonSize,
	resolveMaxDocSize,
	resolveMaxFieldSize,
	validateDocumentData,
	validateDocumentSize,
	validateQueryFilter
} from './query-validator';
import { errWithDiagnostic, formatDiagnosticMessage, logFromLink } from './logger';

async function writeSet(
	coll: Collection,
	conf: MgCollectionProperties,
	request: MgRequest,
	opened: boolean,
	toClosed: boolean,
	customQuery?: any,
	mongo?: Link,
	collectionName?: string
): Promise<MgResult> {
	let setObj: any = {};
	const push: any = {};
	const date = new Date().getTime();
	const p = conf.properties;
	const properties = opened ? conf.set : conf.setClosed;
	const targetColl = collectionName || coll.collectionName;
	const traceId = request.traceId || request.trace;
	if (properties === '*') {
		setObj = request.data.set;
		for (const prop in setObj) {
			if (setObj.hasOwnProperty(prop)) {
				const history = p.history.replace('*', prop);
				push[history] = {
					value: setObj[prop],
					date,
					id: request.user,
					ips: request.ips,
					...(traceId ? { trace: traceId } : {})
				};
			}
		}
	} else if (Array.isArray(properties)) {
		properties.forEach(prop => {
			if (request.data.set[prop] !== undefined) {
				setObj[prop] = request.data.set[prop];
				const history = p.history.replace('*', prop);
				push[history] = {
					value: setObj[prop],
					date,
					id: request.user,
					ips: request.ips,
					...(traceId ? { trace: traceId } : {})
				};
			}
		});
	}
	if (toClosed) {
		const w = {
			date,
			id: request.user,
			ips: request.ips,
			...(traceId ? { trace: traceId } : {})
		};
		setObj[p.closed] = true;
		setObj._wClose = w;
	}
	if (Object.keys(setObj).length) {
		const maxDocSize = resolveMaxDocSize(conf);
		const incomingDelta =
			calculateBsonSize(setObj) + (Object.keys(push).length ? calculateBsonSize(push) : 0);
		if (incomingDelta > maxDocSize) {
			return errWithDiagnostic(
				`Document exceeds maximum allowed size (${incomingDelta} bytes > ${maxDocSize} bytes)`,
				`Set mutation delta (${incomingDelta} bytes including history) exceeds maxDocSize (${maxDocSize} bytes) on collection '${targetColl}'`,
				{
					reason: 'document_size_exceeded',
					collection: targetColl,
					operation: 'set',
					incomingBytes: incomingDelta,
					maxDocSize
				}
			);
		}

		const update = {
			$set: setObj,
			$push: push
		};
		const upsert = conf.upsert;
		const queryToUse = customQuery || request.data.query;
		const maxExistingSize = maxDocSize - incomingDelta;
		const sizeGuardedQuery = {
			...queryToUse,
			$expr: { $lte: [{ $bsonSize: '$$ROOT' }, maxExistingSize] }
		};
		try {
			const result = await coll.updateOne(sizeGuardedQuery, update, { upsert: false });
			const isExplicitZeroMatch = Boolean(
				result &&
				('matchedCount' in result || 'modifiedCount' in result) &&
				!result.matchedCount &&
				!result.modifiedCount &&
				!result.upsertedCount
			);

			if (isExplicitZeroMatch) {
				const exists = typeof coll.findOne === 'function'
					? await coll.findOne(queryToUse, { projection: { _id: 1 } })
					: null;
				if (exists) {
					return errWithDiagnostic(
						`Document exceeds maximum allowed size (${maxDocSize} bytes)`,
						`Cumulative document size limit exceeded on collection '${targetColl}' during 'set': existing document plus mutation delta (${incomingDelta} bytes) would exceed maxDocSize (${maxDocSize} bytes)`,
						{
							reason: 'document_size_exceeded',
							collection: targetColl,
							operation: 'set',
							incomingBytes: incomingDelta,
							maxDocSize
						}
					);
				}
				if (upsert) {
					await coll.updateOne(queryToUse, update, { upsert: true });
					return { response: { msg: 'información guardada' } };
				}
				if (customQuery) {
					return { response: { error: 'not_matched' } };
				}
			}

			if (customQuery) {
				const isMatched =
					result &&
					(result.matchedCount > 0 ||
						result.modifiedCount > 0 ||
						result.upsertedCount > 0 ||
						(!('matchedCount' in result) && !('modifiedCount' in result)));
				if (isMatched) {
					return { response: { msg: 'información guardada' } };
				}
				return { response: { error: 'not_matched' } };
			}
			return { response: { msg: 'información guardada' } };
		} catch (err) {
			logFromLink(mongo, {
				level: 'error',
				collection: targetColl,
				operation: 'set',
				user: request.user,
				message: formatDiagnosticMessage(targetColl, 'set', request.user, 'An internal database error occurred (error mongo.set document)'),
				err
			});
			return { response: { error: 'ha ocurrido un error', msg: 'error mongo.set document' } };
		}
	} else {
		const requestedFields = request.data?.set ? Object.keys(request.data.set) : [];
		const stateLabel = opened ? 'open (conf.set)' : 'closed (conf.setClosed)';
		const allowedDesc = properties === '*' ? '*' : JSON.stringify(properties || []);
		return errWithDiagnostic(
			'$set is empty',
			`None of the requested fields ${JSON.stringify(requestedFields)} are allowed for ${stateLabel} document in collection '${targetColl}' (allowed: ${allowedDesc})`,
			{
				reason: 'fields_not_allowed_in_set',
				collection: targetColl,
				documentOpen: opened,
				requestedFields,
				allowedFields: properties || []
			}
		);
	}
}

export async function set(mongo: Link, collection: string, request: MgRequest): Promise<MgResult> {
	if (!request.data || !request.data.set || !request.data.query) {
		return { response: { error: 'data or query is undefined' } };
	}
	const validQ = validateQueryFilter(request.data.query);
	if (!validQ.valid) {
		return { response: { error: validQ.reason || 'Consulta no válida' } };
	}
	const conf: MgCollectionProperties | undefined = mongo.getCollectionProperties(collection);
	const maxFieldSize = resolveMaxFieldSize(conf);
	const maxDocSize = resolveMaxDocSize(conf);
	const valSetData = validateDocumentData(request.data.set, 0, maxFieldSize);
	if (!valSetData.valid) {
		const reason = valSetData.reason || 'documento con propiedad no permitida';
		if (reason.includes('exceeds maximum allowed size')) {
			return errWithDiagnostic(
				reason,
				`Field size limit exceeded on collection '${collection}' during 'set': ${reason} (maxFieldSize: ${maxFieldSize})`,
				{ reason: 'field_size_exceeded', collection, operation: 'set', maxFieldSize }
			);
		}
		return { response: { error: 'documento con propiedad no permitida' } };
	}
	const valSetSize = validateDocumentSize(request.data.set, maxDocSize);
	if (!valSetSize.valid) {
		const reason = valSetSize.reason || `Document exceeds maximum allowed size (${maxDocSize} bytes)`;
		return errWithDiagnostic(
			reason,
			`Document size limit exceeded on collection '${collection}' during 'set': ${reason} (maxDocSize: ${maxDocSize})`,
			{ reason: 'document_size_exceeded', collection, operation: 'set', maxDocSize }
		);
	}
	const coll = mongo.db.collection(collection);
	if (conf) {
		const p = conf.properties;
		const query = { ...request.data.query };
		if (conf.versionable) {
			query[p.isLast] = true;
		}
		if (conf.closable) {
			try {
				const targetQuery = { ...query, [p.closed]: { $ne: true } };
				if (conf.exclusive) {
					targetQuery[`${p.w}.id`] = request.user;
				}
				if (conf.closeTime >= 0) {
					const minDate = new Date().getTime() - conf.closeTime * 60000;
					targetQuery[p.date] = { $gte: minDate };
				}

				const atomicRes = await writeSet(
					coll,
					conf,
					{ ...request, data: { ...request.data, query } },
					true,
					false,
					targetQuery,
					mongo,
					collection
				);
				if (atomicRes.response && (atomicRes.response.msg || atomicRes.response.error?.includes('exceeds maximum allowed size'))) {
					return atomicRes;
				}

				const doc = await coll.findOne(query);
				if (!doc) {
					return { response: { error: 'error en mongo.set, no se encontró el documento' } };
				}
				if (conf.exclusive) {
					if (doc[p.w]?.id !== request.user) {
						return errWithDiagnostic(
							'Usuario no es propietario del documento',
							`Collection '${collection}' has 'exclusive: true' and the document creator (${p.w}.id: ${doc[p.w]?.id}) does not match current user (${request.user})`,
							{
								reason: 'exclusive_owner_mismatch',
								collection,
								operation: 'set',
								exclusive: true,
								documentCreator: doc[p.w]?.id,
								user: request.user
							}
						);
					}
				}
				let opened = false;
				let toClosed = false;
				if (!doc[p.closed]) {
					if (conf.closeTime >= 0) {
						const milli = new Date().getTime() - doc[p.date];
						const min = milli / 60000;
						if (conf.closeTime > min) {
							opened = true;
						} else {
							toClosed = true;
						}
					} else {
						opened = true;
					}
				}
				return writeSet(coll, conf, { ...request, data: { ...request.data, query } }, opened, toClosed, undefined, mongo, collection);
			} catch (err) {
				logFromLink(mongo, {
					level: 'error',
					collection,
					operation: 'set',
					user: request.user,
					message: formatDiagnosticMessage(collection, 'set', request.user, 'Error in mongo.set operation'),
					err
				});
				return { response: { error: 'error en mongo.set' } };
			}
		} else {
			return writeSet(coll, conf, { ...request, data: { ...request.data, query } }, true, false, undefined, mongo, collection);
		}
	}
	return errWithDiagnostic(
		'Colección no configurada',
		`Collection '${collection}' does not exist in the Monguments collections configuration`,
		{ reason: 'collection_not_configured', collection, operation: 'set' }
	);
}
