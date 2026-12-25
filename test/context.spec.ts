/** Which tenant is set, and when: nested calls, many at once, lazy queries, cursors, all tenants. */
import { createServer, request } from 'node:http';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTenancy } from '../src';
import { type Lab, MAJOR, names, open, refused } from './support/mongo';

const tenancy = createTenancy();
const { runAsTenant, runForAllTenants } = tenancy;
let lab: Lab;
let Student: any;
let rows: any;

beforeAll(async () => {
  lab = await open();
  const schema = new lab.m.Schema({
    name: String,
    n: Number,
    friend: { type: lab.m.Schema.Types.ObjectId, ref: 'Student' },
  });
  schema.plugin(tenancy.plugin);
  Student = lab.m.model('Student', schema);
  rows = lab.db.collection('students');
});

beforeEach(async () => {
  await rows.deleteMany({});
  const _id = new lab.m.Types.ObjectId();
  await rows.insertMany([
    { _id, name: 'A1', tenantId: 'a', friend: _id },
    { name: 'A2', tenantId: 'a', friend: _id },
    { name: 'B1', tenantId: 'b', friend: _id },
  ]);
});

it('runs on the version of Mongoose that was asked for', () => {
  const asked = process.env.MTG_MONGOOSE || '9';
  if (/^\d$/.test(asked)) expect(MAJOR).toBe(Number(asked));
});

describe('runAsTenant()', () => {
  it('awaits a query that is returned as it is', async () => {
    expect(names(await runAsTenant('a', () => Student.find({}).lean()))).toBe('A1,A2');
  });

  it('refuses a query that is made inside but awaited outside', async () => {
    let query: any;
    await runAsTenant('a', async () => {
      query = Student.find({}).lean();
    });
    await refused(() => query, 'NO_TENANT');
  });

  it('keeps 200 requests at the same time apart', async () => {
    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        runAsTenant(i % 2 ? 'a' : 'b', async () => {
          await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
          const first = names(await Student.find({}).lean());
          await null;
          return [first, names(await Student.aggregate([{ $match: {} }]))].join('|');
        }),
      ),
    );
    results.forEach((result, i) => expect(result).toBe(i % 2 ? 'A1,A2|A1,A2' : 'B1|B1'));
  });

  it('can be nested', async () => {
    const result = await runAsTenant('a', async () => [
      names(await runAsTenant('b', () => Student.find().lean())),
      names(await Student.find().lean()),
    ]);
    expect(result).toEqual(['B1', 'A1,A2']);
  });

  it('passes on errors and results', async () => {
    await expect(runAsTenant('a', () => Promise.reject(new Error('mine')))).rejects.toThrow('mine');
    await expect(
      runAsTenant('a', () => {
        throw new Error('mine');
      }),
    ).rejects.toThrow('mine');
    expect(await runAsTenant('a', () => 5)).toBe(5);
  });

  it.each([undefined, null, '', { $ne: null }, ['a'], true, NaN, 'a\0b'])(
    'refuses the id %j',
    async (id: any) => {
      await refused(() => runAsTenant(id, () => Student.find()), 'INVALID_TENANT_ID');
      await refused(() => Student.byTenant(id).find(), 'INVALID_TENANT_ID');
    },
  );

  it('takes special characters in an id', async () => {
    for (const id of ['a.b*(c)', 'x\ny', 'x\n', 'ü[1]', '$x\\', '^a|b$', 'a/i', ' a']) {
      await runAsTenant(id, () => Student.create({ name: id }));
      expect(names(await runAsTenant(id, () => Student.find()))).toBe(id);
    }
    expect(names(await runAsTenant('a', () => Student.find()))).toBe('A1,A2');
  });

  it('stores a number or an ObjectId as text', async () => {
    const id = new lab.m.Types.ObjectId();
    await runAsTenant(7, () => Student.create({ name: 'seven' }));
    await runAsTenant(id, () => Student.create({ name: 'object' }));
    expect(await rows.findOne({ name: 'seven' })).toMatchObject({ tenantId: '7' });
    expect(await rows.findOne({ name: 'object' })).toMatchObject({ tenantId: String(id) });
    expect(names(await runAsTenant('7', () => Student.find()))).toBe('seven');
  });

  it('currentTenant() tells the tenant', async () => {
    expect(tenancy.currentTenant()).toBeUndefined();
    expect(await runAsTenant(7, () => tenancy.currentTenant())).toBe('7');
    expect(await runForAllTenants('test', () => tenancy.currentTenant())).toBeUndefined();
  });
});

describe('runForAllTenants()', () => {
  it('reads and changes the data of all tenants', async () => {
    expect(names(await runForAllTenants('report', () => Student.find().lean()))).toBe('A1,A2,B1');
    await runForAllTenants('fix', () => Student.updateMany({}, { n: 1 }));
    expect(await rows.countDocuments({ n: 1 })).toBe(3);
    expect(await runForAllTenants('report', () => Student.estimatedDocumentCount())).toBe(3);
  });

  it('needs a reason', async () => {
    for (const reason of ['', '  ', undefined] as any[]) {
      await refused(() => runForAllTenants(reason, () => 1), 'CONFIGURATION');
    }
  });

  it('needs a tenant in every new document', async () => {
    const all = (work: () => unknown) => runForAllTenants('import', work);
    await refused(() => all(() => Student.create({ name: 'X' })), 'NO_TENANT');
    await refused(() => all(() => Student.insertMany([{ name: 'X' }])), 'NO_TENANT');
    await refused(() => all(() => Student.replaceOne({ name: 'A1' }, { name: 'X' })), 'NO_TENANT');
    await refused(
      () => all(() => Student.bulkWrite([{ insertOne: { document: { name: 'X' } } }])),
      'NO_TENANT',
    );
    expect(await rows.countDocuments({ name: 'X' })).toBe(0);

    await all(() => Student.create({ name: 'X', tenantId: 'c' }));
    await all(() => Student.bulkWrite([{ insertOne: { document: { name: 'X', tenantId: 'c' } } }]));
    expect(await rows.countDocuments({ name: 'X', tenantId: 'c' })).toBe(2);
  });

  it('gives way to an inner tenant', async () => {
    const result = await runForAllTenants('loop', () =>
      runAsTenant('b', () => Student.find().lean()),
    );
    expect(names(result)).toBe('B1');
  });
});

describe('cursors', () => {
  it('of tenant a, read later without a tenant, gives only a', async () => {
    let cursor: any;
    await runAsTenant('a', async () => {
      cursor = Student.find({}).cursor();
      await cursor.next();
    });
    const rest = [];
    let document;
    while ((document = await cursor.next())) rest.push(document);
    expect(names(rest)).toBe('A2');
  });

  it('of tenant a, read inside b, populates from a', async () => {
    let cursor: any;
    await runAsTenant('a', async () => {
      cursor = Student.find({}).populate('friend').cursor();
    });
    const friends = await runAsTenant('b', async () => {
      const found = [];
      let document;
      while ((document = await cursor.next())) found.push(document.friend?.name);
      return found;
    });
    expect(friends).toEqual(['A1', 'A1']);
  });

  it('work as a stream', async () => {
    const found = await runAsTenant('a', async () => {
      const all: any[] = [];
      for await (const document of Student.find().cursor({ batchSize: 1 })) all.push(document);
      for await (const document of Student.aggregate([{ $match: {} }]).cursor()) all.push(document);
      return all;
    });
    expect(names(found)).toBe('A1,A1,A2,A2');
  });

  it('eachAsync() calls back in the tenant around it', async () => {
    const seen: string[] = [];
    await runAsTenant('b', () =>
      Student.byTenant('a')
        .find({ name: 'A1' })
        .cursor()
        .eachAsync(async () => {
          seen.push(names(await Student.find()));
        }),
    );
    expect(seen).toEqual(['B1']);
  });
});

describe('a server that reads the body itself, as upload parsers do', () => {
  /** Sends a body to each tenant at the same time, and gives the answers. */
  const answers = async (handle: (req: any, answer: (work: () => any) => void) => void) => {
    const server = createServer((req, res) => {
      handle(req, (work) => {
        Promise.resolve()
          .then(work)
          .then(
            (found: any[]) => res.end(names(found)),
            (error) => res.end(error.code),
          );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as any;
    const send = (tenant: string) =>
      new Promise<string>((resolve, reject) => {
        const options = { port, method: 'POST', headers: { tenant } };
        const sent = request(options, (response) => {
          let text = '';
          response.on('data', (chunk) => (text += chunk)).on('end', () => resolve(text));
        });
        sent.on('error', reject);
        sent.write('x'.repeat(70_000));
        setTimeout(() => sent.end('y'), 20);
      });
    try {
      return await Promise.all(['a', 'b', 'a', 'b'].map(send));
    } finally {
      server.close();
    }
  };
  const readBody = (req: any, next: () => void) => req.on('data', () => {}).on('end', next);

  it('loses the tenant that was set before: an error, not the data of others', async () => {
    const found = await answers((req, answer) => {
      void runAsTenant(req.headers.tenant, () => readBody(req, () => answer(() => Student.find())));
    });
    expect(found).toEqual(['NO_TENANT', 'NO_TENANT', 'NO_TENANT', 'NO_TENANT']);
  });

  it('keeps the tenant that is set after it, as the README says', async () => {
    const found = await answers((req, answer) => {
      const next = () => answer(() => runAsTenant(req.headers.tenant, () => Student.find()));
      void runAsTenant(req.headers.tenant, () => readBody(req, next));
    });
    expect(found).toEqual(['A1,A2', 'B1', 'A1,A2', 'B1']);
  });
});
