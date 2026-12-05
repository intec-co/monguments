import { MgRequest } from '../../lib/interfaces';
import { Monguments } from '../../lib/monguments';
import { MongumentsMock } from '../helpers/monguments-mock';

describe('Document Versioning E2E', () => {
	let mgMock: MongumentsMock;
	let mg: Monguments;

	beforeAll(async () => {
		mgMock = new MongumentsMock();
		mg = await mgMock.newMg();
	});

	afterAll(async () => {
		if (mgMock) {
			await mgMock.close();
		}
	});

	it('should create a new version when versionTime window has passed', async () => {
		const pastTimestamp = new Date().getTime() - (60 * 1000);
		const initialDoc = {
			id: 10,
			content: 'initial version 1',
			_date: pastTimestamp,
			_isLast: true
		};

		const coll = mg.getCollection('versionable1');
		await coll.insertOne(initialDoc);

		const req: MgRequest = {
			data: {
				id: 10,
				content: 'version 2 updated'
			},
			operation: 'write',
			user: 0
		};

		await mg.process('versionable1', req, 'RW_');

		const latestDoc = await coll.findOne({ id: 10, _isLast: true });
		expect(latestDoc).toBeDefined();
		expect(latestDoc!.content).toBe('version 2 updated');

		const oldDoc = await coll.findOne({ id: 10, _isLast: false });
		expect(oldDoc).toBeDefined();
		expect(oldDoc!.content).toBe('initial version 1');
	});

	it('should overwrite existing version in-place when within versionTime window', async () => {
		const collName = 'versionable1';
		const req1: MgRequest = {
			data: {
				id: 20,
				content: 'versionable content 1'
			},
			operation: 'write',
			user: 0
		};

		await mg.process(collName, req1, 'RW_');

		const req2: MgRequest = {
			data: {
				id: 20,
				content: 'versionable content 1 edited'
			},
			operation: 'write',
			user: 0
		};

		await mg.process(collName, req2, 'RW_');

		const docs = await mg.getCollection(collName).find({ id: 20 }).toArray();
		expect(docs.length).toBe(1);
		expect(docs[0].content).toBe('versionable content 1 edited');
	});

	it('should maintain primary key ids and history flag accurately for versionable2 collection', async () => {
		const collName = 'versionable2';
		const req1: MgRequest = {
			data: {
				content: 'versionable2 initial'
			},
			operation: 'write',
			user: 1
		};

		const res1 = await mg.write(collName, req1);
		const createdDoc = res1.data;

		const req2: MgRequest = {
			data: {
				_id: createdDoc._id,
				content: 'versionable2 updated'
			},
			operation: 'write',
			user: 1
		};

		await mg.process(collName, req2, 'RW_');

		const readReq: MgRequest = {
			data: {
				_id: createdDoc._id
			},
			operation: 'read',
			user: 1
		};

		const historicalVersion = await mg.db.collection(collName).findOne({ id: createdDoc._id, _isLast: false });
		const cursor = mg.read(collName, readReq);
		const activeDoc = await cursor!.next();

		expect(historicalVersion!.content).toBe('versionable2 initial');
		expect(activeDoc._id).toBe(createdDoc._id);
		expect(activeDoc.content).toBe('versionable2 updated');
	});

	it('should normalize a legacy document missing _isLast on write instead of failing with concurrency conflict', async () => {
		const coll = mg.getCollection('versionable1');
		await coll.insertOne({
			id: 701,
			content: 'legacy without isLast'
		});

		const res = await mg.process(
			'versionable1',
			{
				data: { id: 701, content: 'updated from legacy' },
				operation: 'write',
				user: 1
			},
			'RW_'
		);

		expect(res.response?.error).toBeUndefined();
		expect(res.response?.msg).toBe('datos versionados');

		const allVersions = await coll.find({ id: 701 }).toArray();
		expect(allVersions).toHaveLength(2);
		const active = allVersions.filter((d) => d._isLast === true);
		const historical = allVersions.filter((d) => d._isLast === false);
		expect(active).toHaveLength(1);
		expect(active[0].content).toBe('updated from legacy');
		expect(historical).toHaveLength(1);
		expect(historical[0].content).toBe('legacy without isLast');
	});

	it('should reject write strictly when only retired (_isLast: false) versions exist for targetId', async () => {
		const coll = mg.getCollection('versionable1');
		await coll.insertOne({
			id: 702,
			content: 'retired/invalidated doc',
			_isLast: false
		});

		const res = await mg.process(
			'versionable1',
			{
				data: { id: 702, content: 'attempt to overwrite retired' },
				operation: 'write',
				user: 1
			},
			'RW_'
		);

		expect(res.response?.error).toBe('Conflicto de concurrencia al buscar versión activa tras 10 intentos');
		const allVersions = await coll.find({ id: 702 }).toArray();
		expect(allVersions).toHaveLength(1);
		expect(allVersions[0]._isLast).toBe(false);
	});
});
