import { BSON } from 'mongodb';
import { DEFAULT_MAX_DOC_SIZE, DEFAULT_MAX_FIELD_SIZE, MgCollectionProperties } from './types';

export const ALLOWED_QUERY_OPERATORS = new Set([
	'$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin',
	'$and', '$or', '$nor', '$not', '$exists', '$type', '$elemMatch',
	'$all', '$regex', '$size', '$options', '$mod'
]);

export const DISALLOWED_PIPELINE_STAGES = new Set([
	'$out', '$merge', '$where', '$function', '$accumulator'
]);

export const PROTOTYPE_POLLUTION_KEYS = new Set([
	'__proto__', 'constructor', 'prototype'
]);

export const FORBIDDEN_COLLECTION_PREFIXES = ['system.', 'admin.', 'config.', 'local.'];

export const DANGEROUS_REDOS_PATTERN = /(\(.+[\+\*]\)[\+\*])/;

export const LEADING_WILDCARD_PATTERN = /^(?:\^)?\.[*+]/;

export const MAX_DEPTH = 10;

export interface ValidationResult {
	valid: boolean;
	reason?: string;
}

/**
 * Validates that the collection name is not a system reserved collection and does not contain null bytes.
 */
export const validateCollectionName = (collection: string): ValidationResult => {
	if (!collection || typeof collection !== 'string') {
		return { valid: false, reason: 'Invalid collection name' };
	}
	if (collection.indexOf('\0') >= 0) {
		return { valid: false, reason: 'Collection name contains null bytes' };
	}
	const lower = collection.toLowerCase();
	for (const prefix of FORBIDDEN_COLLECTION_PREFIXES) {
		if (lower.startsWith(prefix)) {
			return { valid: false, reason: `Access denied to system collection: ${collection}` };
		}
	}
	return { valid: true };
};

/**
 * Validates regex security against ReDoS and excessive length.
 */
export const validateRegexPattern = (pattern: any, allowLeadingWildcard: boolean = false): ValidationResult => {
	let strPattern = pattern;
	if (pattern instanceof RegExp) {
		strPattern = pattern.source;
	}
	if (typeof strPattern === 'string') {
		if (strPattern.length > 150) {
			return {
				valid: false,
				reason: 'Regex expression exceeds maximum allowed length (150 characters)'
			};
		}
		if (DANGEROUS_REDOS_PATTERN.test(strPattern)) {
			return {
				valid: false,
				reason: 'Regex pattern potentially vulnerable to ReDoS (nested quantifiers)'
			};
		}
		if (!allowLeadingWildcard && LEADING_WILDCARD_PATTERN.test(strPattern)) {
			return {
				valid: false,
				reason: "No se permiten expresiones regulares con comodines iniciales como '.*' o '.+' que anulen el índice"
			};
		}
	}
	return { valid: true };
};

export const isFieldAllowedForRegex = (field: string, allowedRegex?: Array<string> | '*'): boolean => {
	if (!allowedRegex) {
		return false;
	}
	if (allowedRegex === '*') {
		return true;
	}
	if (Array.isArray(allowedRegex)) {
		return allowedRegex.includes(field);
	}
	return false;
};

export const processAndValidateRegex = (
	query: any,
	conf?: MgCollectionProperties,
	operation: string = 'readList',
	currentField: string = ''
): ValidationResult => {
	if (query === null || query === undefined || typeof query !== 'object') {
		return { valid: true };
	}

	if (query instanceof Date) {
		return { valid: true };
	}

	const isFullSearch = conf?.regexFullSearch === true;

	if (query instanceof RegExp) {
		if (operation === 'read') {
			return {
				valid: false,
				reason: 'No se permite el uso de expresiones regulares en la operación read'
			};
		}
		if (!isFieldAllowedForRegex(currentField, conf?.regex)) {
			return {
				valid: false,
				reason: `El campo '${currentField}' no está habilitado para búsqueda por regex`
			};
		}
		const validPat = validateRegexPattern(query, isFullSearch);
		if (!validPat.valid) {
			return validPat;
		}
		return { valid: true };
	}

	if (Array.isArray(query)) {
		for (let i = 0; i < query.length; i++) {
			const item = query[i];
			if (item instanceof RegExp) {
				if (operation === 'read') {
					return {
						valid: false,
						reason: 'No se permite el uso de expresiones regulares en la operación read'
					};
				}
				if (!isFieldAllowedForRegex(currentField, conf?.regex)) {
					return {
						valid: false,
						reason: `El campo '${currentField}' no está habilitado para búsqueda por regex`
					};
				}
				const validPat = validateRegexPattern(item, isFullSearch);
				if (!validPat.valid) {
					return validPat;
				}
				if (!isFullSearch && !item.source.startsWith('^')) {
					query[i] = new RegExp('^' + item.source, item.flags);
				}
			} else if (typeof item === 'object' && item !== null) {
				const res = processAndValidateRegex(item, conf, operation, currentField);
				if (!res.valid) {
					return res;
				}
			}
		}
		return { valid: true };
	}

	const keys = Object.keys(query);
	for (const key of keys) {
		const val = query[key];

		if (key === '$regex') {
			if (operation === 'read') {
				return {
					valid: false,
					reason: 'No se permite el uso de expresiones regulares en la operación read'
				};
			}
			if (!isFieldAllowedForRegex(currentField, conf?.regex)) {
				return {
					valid: false,
					reason: `El campo '${currentField}' no está habilitado para búsqueda por regex`
				};
			}
			const validPat = validateRegexPattern(val, isFullSearch);
			if (!validPat.valid) {
				return validPat;
			}
			if (!isFullSearch) {
				if (typeof val === 'string') {
					if (!val.startsWith('^')) {
						query[key] = '^' + val;
					}
				} else if (val instanceof RegExp) {
					if (!val.source.startsWith('^')) {
						query[key] = new RegExp('^' + val.source, val.flags);
					}
				}
			}
			continue;
		}

		if (val instanceof RegExp) {
			if (operation === 'read') {
				return {
					valid: false,
					reason: 'No se permite el uso de expresiones regulares en la operación read'
				};
			}
			const targetField = key.startsWith('$') ? currentField : key;
			if (!isFieldAllowedForRegex(targetField, conf?.regex)) {
				return {
					valid: false,
					reason: `El campo '${targetField}' no está habilitado para búsqueda por regex`
				};
			}
			const validPat = validateRegexPattern(val, isFullSearch);
			if (!validPat.valid) {
				return validPat;
			}
			if (!isFullSearch && !val.source.startsWith('^')) {
				query[key] = new RegExp('^' + val.source, val.flags);
			}
			continue;
		}

		if (typeof val === 'object' && val !== null) {
			const nextField = key.startsWith('$') ? currentField : key;
			const res = processAndValidateRegex(val, conf, operation, nextField);
			if (!res.valid) {
				return res;
			}
		}
	}

	return { valid: true };
};

/**
 * Recursively validates that a search query filter contains only
 * allowed operators, no null/undefined injections, prototype pollution, ReDoS, or excessive depth.
 */
export const validateQueryFilter = (query: any, depth: number = 0, allowLeadingWildcard: boolean = false): ValidationResult => {
	if (depth > MAX_DEPTH) {
		return {
			valid: false,
			reason: `Exceeded maximum allowed nesting depth (${MAX_DEPTH} levels)`
		};
	}

	if (query === null || query === undefined) {
		return { valid: true };
	}

	if (typeof query !== 'object') {
		return { valid: true };
	}

	if (query instanceof Date) {
		return { valid: true };
	}

	if (query instanceof RegExp) {
		return validateRegexPattern(query, allowLeadingWildcard);
	}

	if (Array.isArray(query)) {
		for (const item of query) {
			if (item === null || item === undefined) {
				return {
					valid: false,
					reason: 'Null or undefined item not allowed in query filter array'
				};
			}
			const res = validateQueryFilter(item, depth + 1, allowLeadingWildcard);
			if (!res.valid) {
				return res;
			}
		}
		return { valid: true };
	}

	const keys = Object.keys(query);
	for (const key of keys) {
		const val = query[key];
		if (val === null || val === undefined) {
			return {
				valid: false,
				reason: `Null or undefined value not allowed in query filter: ${key}`
			};
		}

		const lowerKey = key.toLowerCase();

		if (PROTOTYPE_POLLUTION_KEYS.has(lowerKey)) {
			return {
				valid: false,
				reason: `Key blocked due to prototype pollution risk: ${key}`
			};
		}

		if (key.startsWith('$')) {
			if (DISALLOWED_PIPELINE_STAGES.has(lowerKey)) {
				return {
					valid: false,
					reason: `Disallowed query operator: ${key}`
				};
			}

			if (!ALLOWED_QUERY_OPERATORS.has(key)) {
				return {
					valid: false,
					reason: `Disallowed query operator: ${key}`
				};
			}

			if (key === '$regex') {
				const regexRes = validateRegexPattern(val, allowLeadingWildcard);
				if (!regexRes.valid) {
					return regexRes;
				}
			}
		}

		const res = validateQueryFilter(val, depth + 1, allowLeadingWildcard);
		if (!res.valid) {
			return res;
		}
	}

	return { valid: true };
};

export const resolveMaxDocSize = (conf?: MgCollectionProperties): number => {
	return conf?.maxDocSize && conf.maxDocSize > 0 ? conf.maxDocSize : DEFAULT_MAX_DOC_SIZE;
};

export const resolveMaxFieldSize = (conf?: MgCollectionProperties): number => {
	return conf?.maxFieldSize && conf.maxFieldSize > 0 ? conf.maxFieldSize : DEFAULT_MAX_FIELD_SIZE;
};

/**
 * Calculates the exact BSON serialized size in bytes of a document object.
 */
export const calculateBsonSize = (doc: Record<string, any>): number => {
	if (!doc || typeof doc !== 'object') {
		return 0;
	}
	try {
		return BSON.calculateObjectSize(doc);
	} catch {
		return Buffer.byteLength(JSON.stringify(doc), 'utf8');
	}
};

/**
 * Validates that a document (or each document in a batch array) does not exceed maxDocSize in BSON bytes.
 */
export const validateDocumentSize = (data: any, maxDocSize: number = DEFAULT_MAX_DOC_SIZE): ValidationResult => {
	if (data === null || data === undefined || typeof data !== 'object') {
		return { valid: true };
	}

	if (Array.isArray(data)) {
		for (const item of data) {
			if (item && typeof item === 'object' && !Array.isArray(item)) {
				const size = calculateBsonSize(item);
				if (size > maxDocSize) {
					return {
						valid: false,
						reason: `Document exceeds maximum allowed size (${size} bytes > ${maxDocSize} bytes)`
					};
				}
			}
		}
		return { valid: true };
	}

	const size = calculateBsonSize(data);
	if (size > maxDocSize) {
		return {
			valid: false,
			reason: `Document exceeds maximum allowed size (${size} bytes > ${maxDocSize} bytes)`
		};
	}

	return { valid: true };
};

const formatFieldSizeError = (fieldPath: string, actual: number, limit: number): string => {
	if (!fieldPath) {
		return `Field value exceeds maximum allowed size (${actual} bytes > ${limit} bytes)`;
	}
	return `Field '${fieldPath}' exceeds maximum allowed size (${actual} bytes > ${limit} bytes)`;
};

/**
 * Recursively validates that document data to insert or update (set/write/add)
 * does not contain '$', prototype pollution keys, excessive nesting depth,
 * or individual string/binary fields exceeding maxFieldSize (UTF-8 / binary bytes).
 */
export const validateDocumentData = (
	data: any,
	depth: number = 0,
	maxFieldSize?: number,
	fieldPath: string = ''
): ValidationResult => {
	if (depth > MAX_DEPTH) {
		return {
			valid: false,
			reason: `Exceeded maximum allowed nesting depth (${MAX_DEPTH} levels)`
		};
	}

	if (data === null || data === undefined) {
		return { valid: true };
	}

	if (typeof data === 'string') {
		if (maxFieldSize !== undefined) {
			const byteLen = Buffer.byteLength(data, 'utf8');
			if (byteLen > maxFieldSize) {
				return {
					valid: false,
					reason: formatFieldSizeError(fieldPath, byteLen, maxFieldSize)
				};
			}
		}
		return { valid: true };
	}

	if (typeof data !== 'object') {
		return { valid: true };
	}

	if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
		if (maxFieldSize !== undefined && data.byteLength > maxFieldSize) {
			return {
				valid: false,
				reason: formatFieldSizeError(fieldPath, data.byteLength, maxFieldSize)
			};
		}
		return { valid: true };
	}

	if (data._bsontype === 'Binary') {
		if (maxFieldSize !== undefined) {
			const byteLen = typeof data.length === 'function' ? data.length() : (data.buffer?.byteLength ?? 0);
			if (byteLen > maxFieldSize) {
				return {
					valid: false,
					reason: formatFieldSizeError(fieldPath, byteLen, maxFieldSize)
				};
			}
		}
		return { valid: true };
	}

	if (data instanceof Date || data instanceof RegExp) {
		return { valid: true };
	}

	if (Array.isArray(data)) {
		for (let i = 0; i < data.length; i++) {
			const itemPath = fieldPath ? `${fieldPath}[${i}]` : `[${i}]`;
			const res = validateDocumentData(data[i], depth + 1, maxFieldSize, itemPath);
			if (!res.valid) {
				return res;
			}
		}
		return { valid: true };
	}

	const keys = Object.keys(data);
	for (const key of keys) {
		const lowerKey = key.toLowerCase();

		if (PROTOTYPE_POLLUTION_KEYS.has(lowerKey)) {
			return {
				valid: false,
				reason: 'Document contains disallowed property'
			};
		}

		if (key.indexOf('$') >= 0) {
			return {
				valid: false,
				reason: 'Document contains disallowed property'
			};
		}

		const nextPath = fieldPath ? `${fieldPath}.${key}` : key;
		const res = validateDocumentData(data[key], depth + 1, maxFieldSize, nextPath);
		if (!res.valid) {
			return res;
		}
	}

	return { valid: true };
};

const SAFE_FIELD_PATH_PATTERN = /^[a-zA-Z0-9_.]+$/;

/**
 * Validates read parameters (lookup, sort, project, link) to prevent injection of
 * disallowed aggregation stages (e.g., $out, $merge, $where) and unsafe link projections/matches.
 */
export const validateReadParams = (params: any, depth: number = 0): ValidationResult => {
	if (depth > MAX_DEPTH) {
		return {
			valid: false,
			reason: `Exceeded maximum allowed nesting depth (${MAX_DEPTH} levels)`
		};
	}

	if (!params || typeof params !== 'object') {
		return { valid: true };
	}

	if (Array.isArray(params.link)) {
		for (const singleLink of params.link) {
			if (!singleLink || typeof singleLink !== 'object' || Array.isArray(singleLink)) {
				continue;
			}
			if (singleLink.project !== undefined) {
				if (typeof singleLink.project !== 'object' || singleLink.project === null || Array.isArray(singleLink.project)) {
					return {
						valid: false,
						reason: 'Invalid link project: must be a plain object'
					};
				}
				for (const [k, v] of Object.entries(singleLink.project)) {
					if (PROTOTYPE_POLLUTION_KEYS.has(k.toLowerCase())) {
						return {
							valid: false,
							reason: `Prototype pollution key in link project: ${k}`
						};
					}
					if (k.startsWith('$')) {
						return {
							valid: false,
							reason: `Disallowed operator in link project: ${k}`
						};
					}
					if (v !== 0 && v !== 1 && v !== true && v !== false) {
						return {
							valid: false,
							reason: `Invalid projection value for field '${k}' in link project`
						};
					}
				}
			}
			if (singleLink.extraMatch !== undefined) {
				if (typeof singleLink.extraMatch !== 'object' || singleLink.extraMatch === null || Array.isArray(singleLink.extraMatch)) {
					return {
						valid: false,
						reason: 'Invalid link extraMatch: must be a plain object'
					};
				}
				for (const [foreignField, rootField] of Object.entries(singleLink.extraMatch)) {
					if (
						typeof foreignField !== 'string' ||
						typeof rootField !== 'string' ||
						PROTOTYPE_POLLUTION_KEYS.has(foreignField.toLowerCase()) ||
						PROTOTYPE_POLLUTION_KEYS.has(rootField.toLowerCase())
					) {
						return {
							valid: false,
							reason: `Prototype pollution or non-string key in link extraMatch: ${foreignField}`
						};
					}
					if (!SAFE_FIELD_PATH_PATTERN.test(foreignField) || !SAFE_FIELD_PATH_PATTERN.test(rootField)) {
						return {
							valid: false,
							reason: `Invalid field path in link extraMatch: '${foreignField}': '${rootField}'`
						};
					}
				}
			}
		}
	}

	const checkObjectKeys = (obj: any, currentDepth: number): ValidationResult => {
		if (currentDepth > MAX_DEPTH) {
			return {
				valid: false,
				reason: `Exceeded maximum allowed nesting depth (${MAX_DEPTH} levels)`
			};
		}

		if (!obj || typeof obj !== 'object') {
			return { valid: true };
		}
		if (Array.isArray(obj)) {
			for (const item of obj) {
				const res = checkObjectKeys(item, currentDepth + 1);
				if (!res.valid) { return res; }
			}
			return { valid: true };
		}
		for (const key of Object.keys(obj)) {
			const lowerKey = key.toLowerCase();
			if (PROTOTYPE_POLLUTION_KEYS.has(lowerKey)) {
				return {
					valid: false,
					reason: `Prototype pollution key in parameters: ${key}`
				};
			}
			if (key.startsWith('$') && DISALLOWED_PIPELINE_STAGES.has(lowerKey)) {
				return {
					valid: false,
					reason: `Disallowed stage or operator in read parameters: ${key}`
				};
			}
			const res = checkObjectKeys(obj[key], currentDepth + 1);
			if (!res.valid) { return res; }
		}
		return { valid: true };
	};

	return checkObjectKeys(params, depth);
};

/**
 * Validates a complete MgRequest payload according to the operation type.
 */
export const validateRequest = (request: any, conf?: MgCollectionProperties): ValidationResult => {
	if (!request || typeof request !== 'object') {
		return { valid: true };
	}

	if (request.params) {
		const res = validateReadParams(request.params);
		if (!res.valid) { return res; }
	}

	const isFullSearch = conf?.regexFullSearch === true;
	const maxDocSize = resolveMaxDocSize(conf);
	const maxFieldSize = resolveMaxFieldSize(conf);

	const op = request.operation;
	if (op === 'read' || op === 'readList' || op === 'count' || op === 'close') {
		if (request.data) {
			const res = validateQueryFilter(request.data, 0, isFullSearch);
			if (!res.valid) { return res; }
			const regRes = processAndValidateRegex(request.data, conf, op);
			if (!regRes.valid) { return regRes; }
		}
		if (request.query) {
			const res = validateQueryFilter(request.query, 0, isFullSearch);
			if (!res.valid) { return res; }
			const regRes = processAndValidateRegex(request.query, conf, op);
			if (!regRes.valid) { return regRes; }
		}
	} else if (op === 'write') {
		if (request.data) {
			const res = validateDocumentData(request.data, 0, maxFieldSize);
			if (!res.valid) { return res; }
			const sizeRes = validateDocumentSize(request.data, maxDocSize);
			if (!sizeRes.valid) { return sizeRes; }
		}
		if (request.query) {
			const res = validateQueryFilter(request.query, 0, isFullSearch);
			if (!res.valid) { return res; }
		}
	} else if (op === 'add') {
		if (request.data) {
			const baseRes = validateDocumentData(request.data);
			if (!baseRes.valid) { return baseRes; }
			const targetPayload = request.data.add !== undefined ? request.data.add : request.data;
			const fieldRes = validateDocumentData(targetPayload, 0, maxFieldSize);
			if (!fieldRes.valid) { return fieldRes; }
			const sizeRes = validateDocumentSize(targetPayload, maxDocSize);
			if (!sizeRes.valid) { return sizeRes; }
		}
		if (request.query) {
			const res = validateQueryFilter(request.query, 0, isFullSearch);
			if (!res.valid) { return res; }
		}
	} else if (op === 'set') {
		if (Array.isArray(request.data)) {
			for (const item of request.data) {
				if (item && typeof item === 'object') {
					if (item.query) {
						const res = validateQueryFilter(item.query, 0, isFullSearch);
						if (!res.valid) { return res; }
					}
					if (item.set) {
						const res = validateDocumentData(item.set, 0, maxFieldSize);
						if (!res.valid) { return res; }
						const sizeRes = validateDocumentSize(item.set, maxDocSize);
						if (!sizeRes.valid) { return sizeRes; }
					}
				}
			}
		} else if (request.data) {
			if (request.data.query) {
				const res = validateQueryFilter(request.data.query, 0, isFullSearch);
				if (!res.valid) { return res; }
			}
			if (request.data.set) {
				const res = validateDocumentData(request.data.set, 0, maxFieldSize);
				if (!res.valid) { return res; }
				const sizeRes = validateDocumentSize(request.data.set, maxDocSize);
				if (!sizeRes.valid) { return sizeRes; }
			}
		}
		if (request.query) {
			const res = validateQueryFilter(request.query, 0, isFullSearch);
			if (!res.valid) { return res; }
		}
		if (request.set) {
			const res = validateDocumentData(request.set, 0, maxFieldSize);
			if (!res.valid) { return res; }
			const sizeRes = validateDocumentSize(request.set, maxDocSize);
			if (!sizeRes.valid) { return sizeRes; }
		}
	} else if (op === 'transition') {
		if (request.query) {
			const res = validateQueryFilter(request.query, 0, isFullSearch);
			if (!res.valid) { return res; }
		}
		if (request.data && typeof request.data === 'object' && !Array.isArray(request.data)) {
			if (request.data.query) {
				const res = validateQueryFilter(request.data.query, 0, isFullSearch);
				if (!res.valid) { return res; }
			}
			const payloadOnly: Record<string, any> = {};
			for (const [k, v] of Object.entries(request.data)) {
				if (k !== 'query') {
					payloadOnly[k] = v;
				}
			}
			const fieldRes = validateDocumentData(payloadOnly, 0, maxFieldSize);
			if (!fieldRes.valid) { return fieldRes; }
			const sizeRes = validateDocumentSize(payloadOnly, maxDocSize);
			if (!sizeRes.valid) { return sizeRes; }
		}
	} else {
		if (request.query) {
			const res = validateQueryFilter(request.query, 0, isFullSearch);
			if (!res.valid) { return res; }
		}
	}

	return { valid: true };
};

/**
 * Maintains backwards compatibility by evaluating whether document data is valid.
 */
export const checkData = (data: any): boolean => {
	return validateDocumentData(data).valid;
};

/**
 * Evaluates whether a projection object uses inclusion semantics (e.g. { field: 1 }).
 */
export const isInclusiveProjection = (project: any): boolean => {
	if (!project || typeof project !== 'object' || Array.isArray(project)) {
		return false;
	}
	for (const [key, val] of Object.entries(project)) {
		if (key === '_id') continue;
		if (val === 1 || val === true || (typeof val === 'object' && val !== null)) {
			return true;
		}
	}
	return false;
};
