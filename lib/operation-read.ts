import { AggregationCursor, FindCursor } from 'mongodb';
import { isInclusiveProjection, processAndValidateRegex, validateQueryFilter, validateReadParams } from './query-validator';
import { Link } from './db-link';
import { MGParamsRead, MgLink, MgRequestRead } from './types';
import { logFromLink } from './logger';

export function sortReferencesLink(sort?: Record<string, any>, links?: MgLink[]): boolean {
	if (!sort || typeof sort !== 'object' || !links || links.length === 0) {
		return false;
	}
	const sortKeys = Object.keys(sort);
	if (sortKeys.length === 0) {
		return false;
	}
	for (const key of sortKeys) {
		for (const singleLink of links) {
			if (singleLink.to && (key === singleLink.to || key.startsWith(`${singleLink.to}.`))) {
				return true;
			}
		}
	}
	return false;
}

function appendLookupStages(aggregation: any[], lookup: MGParamsRead['lookup']): void {
	if (Array.isArray(lookup)) {
		for (const collLookup of lookup as any[]) {
			if (collLookup && typeof collLookup === 'object' && Object.keys(collLookup).some(k => k.startsWith('$'))) {
				aggregation.push(collLookup);
			} else {
				aggregation.push({ $lookup: collLookup });
			}
		}
	} else if (lookup && typeof lookup === 'object' && Object.keys(lookup).some(k => k.startsWith('$'))) {
		aggregation.push(lookup);
	} else {
		aggregation.push({ $lookup: lookup });
	}
}

function readAggregation(mongo: Link, collection: string, query: any, params: MGParamsRead, op?: string): AggregationCursor {
	const aggregation: any[] = [];
	aggregation.push({ $match: query });

	const effectiveLimit = params.limit !== undefined ? params.limit : (op === 'read' ? 1 : undefined);
	const sortOnLink = sortReferencesLink(params.sort, params.link);

	if (!sortOnLink) {
		if (params.sort !== undefined) {
			aggregation.push({ $sort: params.sort });
		}
		if (params.skip) {
			aggregation.push({ $skip: params.skip });
		}
		if (effectiveLimit) {
			aggregation.push({ $limit: effectiveLimit });
		}
		appendLookupStages(aggregation, params.lookup);
	} else {
		appendLookupStages(aggregation, params.lookup);
		if (params.sort !== undefined) {
			aggregation.push({ $sort: params.sort });
		}
		if (params.skip) {
			aggregation.push({ $skip: params.skip });
		}
		if (effectiveLimit) {
			aggregation.push({ $limit: effectiveLimit });
		}
	}

	if (params.project) {
		if (isInclusiveProjection(params.project) && params.link) {
			for (const singleLink of params.link) {
				if (singleLink.to && params.project[singleLink.to] === undefined) {
					params.project[singleLink.to] = 1;
				}
			}
		}
		aggregation.push({ $project: params.project });
	}

	return mongo.collection(collection)
		.aggregate(aggregation);
}
function readDirect(mongo: Link, collection: string, query: any, params: MGParamsRead): FindCursor {
	const cursor = mongo.collection(collection)
		.find(query);
	if (params.sort !== undefined) {
		cursor.sort(params.sort);
	}
	if (params.skip) {
		cursor.skip(params.skip);
	}
	if (params.limit) {
		cursor.limit(params.limit);
	}
	if (params.project) {
		cursor.project(params.project);
	}

	return cursor;
}

export function read(mongo: Link, collection: string, request: MgRequestRead, op?: string): FindCursor | AggregationCursor {
	const conf = mongo.getCollectionProperties(collection);
	const isFullSearch = conf?.regexFullSearch === true;
	const validQuery = validateQueryFilter(request.data, 0, isFullSearch);
	if (!validQuery.valid) {
		throw new Error(validQuery.reason || 'Consulta no válida');
	}
	if (request.params) {
		const validParams = validateReadParams(request.params);
		if (!validParams.valid) {
			throw new Error(validParams.reason || 'Parámetros de consulta no válidos');
		}
	}

	const operation = op || (request as any).operation || 'readList';
	const validRegex = processAndValidateRegex(request.data, conf, operation);
	if (!validRegex.valid) {
		throw new Error(validRegex.reason || 'Expresión regular no válida');
	}
	const maxLimit = conf?.maxLimit || 1000;
	const query = request.data;
	let params = request.params;

	if (conf) {
		const p = conf.properties;
		if (conf.versionable && query[p.isLast] === undefined) {
			query[p.isLast] = true;
		}
		if (conf.id !== '_id') {
			if (!params) {
				params = { project: {} };
			} else if (params.project === undefined) {
				params.project = {};
			}
			if (params.project._id === undefined) { params.project._id = 0; }
		}
	} else {
		logFromLink(
			mongo,
			{
				level: 'error',
				collection,
				operation,
				message: `Configuration not found for ${collection}`
			},
			true
		);
	}

	if (params && params.limit !== undefined && params.limit > maxLimit) {
		params.limit = maxLimit;
	}

	if (params) {
		if (params.lookup) {
			return readAggregation(mongo, collection, query, params, operation);
		}

		return readDirect(mongo, collection, query, params);
	}

	return mongo.collection(collection)
		.find(query);
}




