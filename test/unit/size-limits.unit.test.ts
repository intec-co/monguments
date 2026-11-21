import { describe, it, expect } from 'vitest';
import { Binary } from 'mongodb';
import {
	DEFAULT_MAX_DOC_SIZE,
	DEFAULT_MAX_FIELD_SIZE,
	MgCollectionProperties,
	MgRequest
} from '../../lib/types';
import { mgCollectionsSchema } from '../../lib/schemas';
import { createMonguments } from '../../lib/monguments';
import {
	calculateBsonSize,
	validateDocumentData,
	validateDocumentSize,
	validateRequest
} from '../../lib/query-validator';

const baseProps: MgCollectionProperties = {
	properties: {
		closed: '_closed',
		date: '_date',
		history: '_*_h',
		isLast: '_isLast',
		w: '_w'
	}
};

describe('Size Limits Unit', () => {
	it('should apply default limits (32 KB doc, 4 KB field) and allow explicit overrides', () => {
		expect(DEFAULT_MAX_DOC_SIZE).toBe(32768);
		expect(DEFAULT_MAX_FIELD_SIZE).toBe(4096);

		const parsed = mgCollectionsSchema.parse({
			defaultColl: { ...baseProps },
			templates: { ...baseProps, maxDocSize: 262144, maxFieldSize: 262144 }
		});
		expect(parsed.templates.maxDocSize).toBe(262144);
		expect(parsed.templates.maxFieldSize).toBe(262144);

		expect(() =>
			mgCollectionsSchema.parse({
				bad: { ...baseProps, maxDocSize: 0 }
			})
		).toThrow();
		expect(() =>
			mgCollectionsSchema.parse({
				bad: { ...baseProps, maxFieldSize: -10 }
			})
		).toThrow();

		const mg = createMonguments({} as any, {
			defaultColl: { ...baseProps },
			templates: { ...baseProps, maxDocSize: 262144, maxFieldSize: 262144 }
		});
		expect(mg.getCollectionProperties('defaultColl')?.maxDocSize).toBe(32768);
		expect(mg.getCollectionProperties('defaultColl')?.maxFieldSize).toBe(4096);
		expect(mg.getCollectionProperties('templates')?.maxDocSize).toBe(262144);
		expect(mg.getCollectionProperties('templates')?.maxFieldSize).toBe(262144);
	});

	it('should validate maxFieldSize in UTF-8 bytes and binary buffers at any depth', () => {
		// Exact boundary passes
		expect(validateDocumentData({ bio: 'a'.repeat(4096) }, 0, 4096).valid).toBe(true);

		// 4097 ASCII bytes fails
		const overAscii = validateDocumentData({ bio: 'a'.repeat(4097) }, 0, 4096);
		expect(overAscii.valid).toBe(false);
		expect(overAscii.reason).toContain("Field 'bio' exceeds maximum allowed size");
		expect(overAscii.reason).toContain('4097 bytes > 4096 bytes');

		// Multi-byte UTF-8: 1025 4-byte emojis = 4100 UTF-8 bytes > 4096
		const overUtf8 = validateDocumentData({ nested: { emoji: '🚀'.repeat(1025) } }, 0, 4096);
		expect(overUtf8.valid).toBe(false);
		expect(overUtf8.reason).toContain("Field 'nested.emoji' exceeds maximum allowed size");
		expect(overUtf8.reason).toContain('4100 bytes > 4096 bytes');

		// Inside arrays
		const overArray = validateDocumentData(
			{ items: [{ text: 'ok' }, { text: 'x'.repeat(5000) }] },
			0,
			4096
		);
		expect(overArray.valid).toBe(false);
		expect(overArray.reason).toContain("Field 'items[1].text' exceeds maximum allowed size");

		// Buffer / Uint8Array / BSON Binary
		const overBuf = validateDocumentData({ raw: Buffer.alloc(4097) }, 0, 4096);
		expect(overBuf.valid).toBe(false);
		expect(overBuf.reason).toContain("Field 'raw' exceeds maximum allowed size");

		const overBin = validateDocumentData({ blob: new Binary(new Uint8Array(4097)) }, 0, 4096);
		expect(overBin.valid).toBe(false);
		expect(overBin.reason).toContain("Field 'blob' exceeds maximum allowed size");
	});

	it('should validate maxDocSize in BSON bytes for single docs and batch arrays', () => {
		expect(calculateBsonSize({ a: 'hello' })).toBe(18);

		// 10 fields of 3500 bytes => each field < 4 KB, total BSON > 32 KB
		const bigDoc: Record<string, string> = {};
		for (let i = 0; i < 10; i++) {
			bigDoc[`f${i}`] = 'a'.repeat(3500);
		}
		expect(validateDocumentData(bigDoc, 0, DEFAULT_MAX_FIELD_SIZE).valid).toBe(true);
		const bigRes = validateDocumentSize(bigDoc, DEFAULT_MAX_DOC_SIZE);
		expect(bigRes.valid).toBe(false);
		expect(bigRes.reason).toContain('Document exceeds maximum allowed size');

		// Passes when collection limit is raised (e.g. templates 256 KB)
		expect(validateDocumentSize(bigDoc, 262144).valid).toBe(true);

		// Batch array: each doc validated individually
		const mediumDoc: Record<string, string> = {};
		for (let i = 0; i < 5; i++) {
			mediumDoc[`f${i}`] = 'b'.repeat(3800);
		}
		expect(validateDocumentSize([mediumDoc, mediumDoc], DEFAULT_MAX_DOC_SIZE).valid).toBe(true);
		expect(validateDocumentSize([{ ok: true }, bigDoc], DEFAULT_MAX_DOC_SIZE).valid).toBe(false);
	});

	it('should enforce limits across write, set, add, and transition in validateRequest', () => {
		const defaultConf: MgCollectionProperties = {
			...baseProps,
			maxDocSize: DEFAULT_MAX_DOC_SIZE,
			maxFieldSize: DEFAULT_MAX_FIELD_SIZE
		};
		const templatesConf: MgCollectionProperties = {
			...baseProps,
			maxDocSize: 262144,
			maxFieldSize: 262144
		};

		// write
		const reqWrite: MgRequest = {
			operation: 'write',
			user: 1,
			data: { html: 'a'.repeat(10000) }
		};
		expect(validateRequest(reqWrite, defaultConf).valid).toBe(false);
		expect(validateRequest(reqWrite, templatesConf).valid).toBe(true);

		// set (single and batch)
		const reqSet: MgRequest = {
			operation: 'set',
			user: 1,
			data: { query: { id: 1 }, set: { bio: 'z'.repeat(4097) } }
		};
		expect(validateRequest(reqSet, defaultConf).valid).toBe(false);

		const reqSetBatch: MgRequest = {
			operation: 'set',
			user: 1,
			data: [
				{ query: { id: 1 }, set: { name: 'ok' } },
				{ query: { id: 2 }, set: { bio: 'z'.repeat(5000) } }
			]
		};
		expect(validateRequest(reqSetBatch, defaultConf).valid).toBe(false);

		// add
		const reqAdd: MgRequest = {
			operation: 'add',
			user: 1,
			data: { query: { id: 1 }, add: { notes: { body: 'n'.repeat(4097) } } }
		};
		expect(validateRequest(reqAdd, defaultConf).valid).toBe(false);

		// transition
		const reqTransitionBad: MgRequest = {
			operation: 'transition',
			user: 1,
			data: { query: { id: { $eq: 1 } }, targetState: 'approved', comment: 'c'.repeat(4097) }
		};
		expect(validateRequest(reqTransitionBad, defaultConf).valid).toBe(false);

		const reqTransitionOk: MgRequest = {
			operation: 'transition',
			user: 1,
			data: { query: { id: { $eq: 1 } }, targetState: 'approved', comment: 'Looks good' }
		};
		expect(validateRequest(reqTransitionOk, defaultConf).valid).toBe(true);
	});
});
