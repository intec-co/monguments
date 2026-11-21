import { Collection } from 'mongodb';
import { Link } from './db-link';
import { MgCollectionProperties, MgRequest, MgResult } from './types';
import {
	calculateBsonSize,
	resolveMaxDocSize,
	resolveMaxFieldSize,
	validateDocumentData,
	validateDocumentSize
} from './query-validator';
import { errWithDiagnostic, formatDiagnosticMessage, logFromLink } from './logger';

async function writeAdd(
	coll: Collection,
	conf: MgCollectionProperties,
	request: MgRequest,
	opened: boolean,
	toClosed: boolean,
	customQuery?: any,
	mongo?: Link,
	collectionName?: string
): Promise<MgResult> {
	const update: any = {};
	const push: any = {};
	const date = new Date().getTime();
	let properties;
	const p = conf.properties;
	const targetColl = collectionName || coll.collectionName;

	const traceId = request.traceId || request.trace;
	const w = {
		date,
		id: request.user,
		ips: request.ips,
		...(traceId ? { trace: traceId } : {})
	};

	if (toClosed) {
		update.$set = {
			_wClose: w
		};
		update.$set[p.closed] = true;
	}
	properties = opened ? conf.add : conf.addClosed;
	if (properties) {
		if (properties === '*') {
			const addData = request.data.add;
			for (const prop in addData) {
				if (addData.hasOwnProperty(prop)) {
					push[prop] = request.data.add[prop];
					if (typeof push[prop] === 'object') {
						push[prop][p.w] = w;
					}
				}
			}
		} else if (Array.isArray(properties)) {
			properties.forEach((prop: string) => {
				if (request.data.add[prop] !== undefined) {
					if (typeof request.data.add[prop] === 'object') {
						push[prop] = request.data.add[prop];
						push[prop][p.w] = w;
					} else {
						push[prop] = request.data.add[prop];
					}
				}
			});
		}

		update.$push = push;
		const maxDocSize = resolveMaxDocSize(conf);
		const incomingDelta =
			calculateBsonSize(push) + (update.$set ? calculateBsonSize(update.$set) : 0);
		if (incomingDelta > maxDocSize) {
			return errWithDiagnostic(
				`Document exceeds maximum allowed size (${incomingDelta} bytes > ${maxDocSize} bytes)`,
				`Add mutation delta (${incomingDelta} bytes) exceeds maxDocSize (${maxDocSize} bytes) on collection '${targetColl}'`,
				{
					reason: 'document_size_exceeded',
					collection: targetColl,
					operation: 'add',
					incomingBytes: incomingDelta,
					maxDocSize
				}
			);
		}

		const queryToUse = customQuery || request.data.query;
		if (conf.owner && request.data[conf.owner] !== undefined && queryToUse[conf.owner] === undefined) {
			queryToUse[conf.owner] = request.data[conf.owner];
		}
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
				!result.modifiedCount
			);
			if (isExplicitZeroMatch) {
				let exists: unknown = null;
				if (typeof coll.findOne === 'function') {
					exists = await coll.findOne(queryToUse, { projection: { _id: 1 } });
				} else if (typeof coll.find === 'function') {
					const cursor = coll.find(queryToUse);
					exists = cursor && typeof cursor.next === 'function' ? await cursor.next() : null;
				}
				if (exists) {
					return errWithDiagnostic(
						`Document exceeds maximum allowed size (${maxDocSize} bytes)`,
						`Cumulative document size limit exceeded on collection '${targetColl}' during 'add': existing document plus pushed payload (${incomingDelta} bytes) would exceed maxDocSize (${maxDocSize} bytes)`,
						{
							reason: 'document_size_exceeded',
							collection: targetColl,
							operation: 'add',
							incomingBytes: incomingDelta,
							maxDocSize
						}
					);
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
				operation: 'add',
				user: request.user,
				message: formatDiagnosticMessage(targetColl, 'add', request.user, 'An internal database error occurred (error mongo.add document)'),
				err
			});
			return { response: { error: 'ha ocurrido un error', msg: 'error mongo.add document' } };
		}
	} else {
		const requestedFields = request.data?.add ? Object.keys(request.data.add) : [];
		const stateLabel = opened ? 'open (conf.add)' : 'closed (conf.addClosed)';
		return errWithDiagnostic(
			'no se puede procesar la solicitud',
			`None of the requested fields ${JSON.stringify(requestedFields)} are allowed for ${stateLabel} document in collection '${targetColl}' (allowed: [])`,
			{
				reason: 'fields_not_allowed_in_add',
				collection: targetColl,
				documentOpen: opened,
				requestedFields,
				allowedFields: []
			}
		);
	}
}

export async function add(mongo: Link, collection: string, request: MgRequest): Promise<MgResult> {
	if (!request.data || !request.data.add || !request.data.query) {
		return { response: { error: 'data or query is undefined' } };
	}
	const conf = mongo.getCollectionProperties(collection);
	const maxFieldSize = resolveMaxFieldSize(conf);
	const maxDocSize = resolveMaxDocSize(conf);
	if (!validateDocumentData(request.data).valid) {
		return { response: { error: 'documento con propiedad no permitida' } };
	}
	const valAddField = validateDocumentData(request.data.add, 0, maxFieldSize);
	if (!valAddField.valid) {
		const reason = valAddField.reason || 'documento con propiedad no permitida';
		if (reason.includes('exceeds maximum allowed size')) {
			return errWithDiagnostic(
				reason,
				`Field size limit exceeded on collection '${collection}' during 'add': ${reason} (maxFieldSize: ${maxFieldSize})`,
				{ reason: 'field_size_exceeded', collection, operation: 'add', maxFieldSize }
			);
		}
		return { response: { error: 'documento con propiedad no permitida' } };
	}
	const valAddSize = validateDocumentSize(request.data.add, maxDocSize);
	if (!valAddSize.valid) {
		const reason = valAddSize.reason || `Document exceeds maximum allowed size (${maxDocSize} bytes)`;
		return errWithDiagnostic(
			reason,
			`Document size limit exceeded on collection '${collection}' during 'add': ${reason} (maxDocSize: ${maxDocSize})`,
			{ reason: 'document_size_exceeded', collection, operation: 'add', maxDocSize }
		);
	}
	const coll = mongo.collection(collection);
	if (conf) {
		const p = conf.properties;
		if (conf.closable) {
			try {
				const date = new Date().getTime();
				const minDate = conf.closeTime >= 0 ? date - conf.closeTime * 60000 : null;
				const openQuery = { ...request.data.query, [p.closed]: { $ne: true } };

				if (minDate !== null) {
					openQuery[p.date] = { $gte: minDate };
				}

				const res = await writeAdd(coll, conf, request, true, false, openQuery, mongo, collection);
				if (res.data !== undefined || (res.response && (res.response.msg || res.response.error?.includes('exceeds maximum allowed size')))) {
					return res;
				}

				// Fallback if open query didn't match (either closed/expired or non-existent)
				const doc = await coll.find(request.data.query).next();
				if (!doc) {
					return { response: { error: 'error en mongo.set, no se encontro el documento' } };
				}
				let opened = false;
				let toClosed = false;
				if (!doc[p.closed]) {
					if (conf.closeTime >= 0) {
						const milli = date - doc[p.date];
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
				return writeAdd(coll, conf, request, opened, toClosed, undefined, mongo, collection);
			} catch (err) {
				logFromLink(mongo, {
					level: 'error',
					collection,
					operation: 'add',
					user: request.user,
					message: formatDiagnosticMessage(collection, 'add', request.user, 'Error in mongo.set operation'),
					err
				});
				return { response: { error: 'error en mongo.set' } };
			}
		} else {
			return writeAdd(coll, conf, request, true, false, undefined, mongo, collection);
		}
	}
	return errWithDiagnostic(
		'Colección no configurada',
		`Collection '${collection}' does not exist in the Monguments collections configuration`,
		{ reason: 'collection_not_configured', collection, operation: 'add' }
	);
}
