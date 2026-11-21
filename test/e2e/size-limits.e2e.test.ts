import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { createMonguments, Monguments } from '../../lib/monguments';
import { MgCollections } from '../../lib/types';

describe('Size Limits & Cumulative Guard E2E (Real MongoDB)', () => {
	let mongoServer: MongoMemoryServer;
	let client: MongoClient;
	let mg: Monguments;

	const collections: MgCollections = {
		strictDocs: {
			id: 'id',
			idAuto: true,
			add: ['items'],
			set: ['note'],
			maxDocSize: 1024,
			maxFieldSize: 400,
			properties: {
				closed: '_closed',
				date: '_date',
				history: '_*_h',
				isLast: '_isLast',
				w: '_w'
			}
		},
		upsertDocs: {
			id: 'id',
			idAuto: false,
			upsert: true,
			set: ['note'],
			maxDocSize: 800,
			maxFieldSize: 300,
			properties: {
				closed: '_closed',
				date: '_date',
				history: '_*_h',
				isLast: '_isLast',
				w: '_w'
			}
		},
		templates: {
			id: '_id',
			idAuto: false,
			maxDocSize: 262144,
			maxFieldSize: 262144,
			properties: {
				closed: '_closed',
				date: '_date',
				history: '_*_h',
				isLast: '_isLast',
				w: '_w'
			}
		}
	};

	beforeAll(async () => {
		mongoServer = await MongoMemoryServer.create();
		client = new MongoClient(mongoServer.getUri());
		await client.connect();
		mg = createMonguments(client.db('size_limits_test'), collections, client);
	});

	afterAll(async () => {
		if (client) {
			await client.close();
		}
		if (mongoServer) {
			await mongoServer.stop();
		}
	});

	it('should reject oversized field and oversized doc on write, but allow templates up to 256 KB', async () => {
		// Field exceeds 400 bytes in strictDocs
		const badField = await mg.process(
			'strictDocs',
			{ operation: 'write', user: 1, data: { title: 'a'.repeat(401) } },
			'RW'
		);
		expect(badField.response?.error).toContain("Field 'title' exceeds maximum allowed size");

		// Multiple small fields exceeding 1024 bytes doc limit
		const badDoc = await mg.process(
			'strictDocs',
			{
				operation: 'write',
				user: 1,
				data: { f1: 'a'.repeat(350), f2: 'b'.repeat(350), f3: 'c'.repeat(350) }
			},
			'RW'
		);
		expect(badDoc.response?.error).toContain('Document exceeds maximum allowed size');

		// Large single HTML field with inline small image allowed in templates (256 KB / 256 KB)
		const bigTemplate = await mg.process(
			'templates',
			{
				operation: 'write',
				user: 1,
				data: { _id: 'tpl-1', html: '<div>' + 'x'.repeat(180000) + '</div>' }
			},
			'RW'
		);
		expect(bigTemplate.response?.error).toBeUndefined();
	});

	it('should enforce cumulative maxDocSize atomically on repeated add operations', async () => {
		const created = await mg.process(
			'strictDocs',
			{ operation: 'write', user: 1, data: { title: 'cumulative-add', items: [] } },
			'RW'
		);
		const docId = created.data.id;
		expect(docId).toBeDefined();

		// Push 220-byte items repeatedly until the 1024-byte ceiling is reached
		let rejected = false;
		let successCount = 0;
		for (let i = 0; i < 6; i++) {
			const res = await mg.process(
				'strictDocs',
				{
					operation: 'add',
					user: 1,
					data: { query: { id: docId }, add: { items: { text: 'p'.repeat(200) } } }
				},
				'RW'
			);
			if (res.response?.error) {
				expect(res.response.error).toContain('Document exceeds maximum allowed size (1024 bytes)');
				rejected = true;
				break;
			}
			successCount++;
		}

		expect(successCount).toBeGreaterThan(0);
		expect(rejected).toBe(true);
	});

	it('should enforce cumulative maxDocSize atomically on repeated set operations (including _*_h history)', async () => {
		const created = await mg.process(
			'strictDocs',
			{ operation: 'write', user: 1, data: { title: 'cumulative-set', note: 'init' } },
			'RW'
		);
		const docId = created.data.id;

		// Each set updates `note` (200 bytes) AND appends to `_note_h` (200+ bytes)
		let rejected = false;
		let successCount = 0;
		for (let i = 0; i < 6; i++) {
			const res = await mg.process(
				'strictDocs',
				{
					operation: 'set',
					user: 1,
					data: { query: { id: docId }, set: { note: `${i}-` + 's'.repeat(180) } }
				},
				'RW'
			);
			if (res.response?.error) {
				expect(res.response.error).toContain('Document exceeds maximum allowed size (1024 bytes)');
				rejected = true;
				break;
			}
			successCount++;
		}

		expect(successCount).toBeGreaterThan(0);
		expect(rejected).toBe(true);
	});

	it('should allow upsert when document does not exist and still enforce cumulative size afterwards', async () => {
		const first = await mg.process(
			'upsertDocs',
			{
				operation: 'set',
				user: 1,
				data: { query: { id: 'u1' }, set: { note: 'v'.repeat(180) } }
			},
			'RW'
		);
		expect(first.response?.msg).toBe('información guardada');

		// Repeated sets on upserted doc should eventually hit the 800-byte limit
		let rejected = false;
		for (let i = 0; i < 6; i++) {
			const res = await mg.process(
				'upsertDocs',
				{
					operation: 'set',
					user: 1,
					data: { query: { id: 'u1' }, set: { note: `${i}-` + 'v'.repeat(180) } }
				},
				'RW'
			);
			if (res.response?.error) {
				expect(res.response.error).toContain('Document exceeds maximum allowed size (800 bytes)');
				rejected = true;
				break;
			}
		}
		expect(rejected).toBe(true);
	});
});
