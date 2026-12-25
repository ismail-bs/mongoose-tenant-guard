/**
 * Random operations, compared with the truth: for each tenant there is a plain
 * database that holds only the rows of that tenant. Whatever the guard returns
 * or changes must be the same as there.
 *
 *   MTG_SEED=7 MTG_OPS=20000 npx vitest run random
 *
 * The filters ask for other tenants on purpose, and rows point at rows of other
 * tenants.
 */
import { describe, expect, it } from 'vitest';
import { createTenancy, TenantError } from '../src';
import { type Lab, open } from './support/mongo';
import { type Models, copy, createOperations, hand } from './support/operations';

const SEED = Number(process.env.MTG_SEED ?? 1);
const COUNT = Number(process.env.MTG_OPS ?? 600);

function createModels({ m }: Lab, plugin?: (schema: any) => void): Models {
  const { Schema } = m;
  const ref = (name: string) => ({ type: Schema.Types.ObjectId, ref: name });
  const common = { uid: Number, own: String, n: Number, s: String };
  const tenant = plugin ? {} : { tenantId: String };
  const item = new Schema({
    ...common,
    ...tenant,
    tags: [String],
    o: { x: Number, y: String },
    ref: ref('Tag'),
    self: ref('Item'),
    pub: ref('Pub'),
  });
  item.virtual('kids', { ref: 'Tag', localField: 'n', foreignField: 'n' });
  const tag = new Schema({ ...common, ...tenant, item: ref('Item') });
  if (plugin) for (const schema of [item, tag]) schema.plugin(plugin);
  return {
    Item: m.model('Item', item, 'items'),
    Tag: m.model('Tag', tag, 'tags'),
    Pub: m.model('Pub', new Schema(common), 'pubs'),
  };
}

/** Some errors come from the way a filter is sent, on either side; both leave the data alone. */
const HARMLESS = /matched twice|both paths/;

describe.each([
  { label: 'three tenants', tenants: ['a', 'b', 'c'], collations: false },
  { label: 'tenants "a" and "A", with collations', tenants: ['a', 'A', 'b'], collations: true },
])('$label', ({ tenants, collations }) => {
  it(
    `${COUNT} operations give the same as separate databases`,
    { timeout: 3_600_000 },
    async () => {
      const tenancy = createTenancy();
      const guarded = await open();
      const models = createModels(guarded, tenancy.plugin);
      tenancy.shared(models.Pub);
      const plain: Record<string, Lab & { models: Models }> = {};
      for (const tenant of tenants) {
        const lab = await open();
        plain[tenant] = { ...lab, models: createModels(lab) };
      }
      const random = createOperations(SEED, tenants, collations, guarded.m.Types.ObjectId);

      /** A form in which equal data is equal: sorted, and without ids that MongoDB made. */
      const canon = (given: any): any => {
        if (given == null) return null;
        const value =
          typeof given.toObject === 'function' && !given._bsontype
            ? given.toObject({ virtuals: false })
            : given;
        if (value._bsontype) return random.known.has(String(value)) ? String(value) : 'NEW';
        if (Array.isArray(value)) {
          return value.map(canon).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
        }
        if (typeof value !== 'object') return value;
        const keys = Object.keys(value).filter((key) => key !== '__v');
        return Object.fromEntries(keys.sort().map((key) => [key, canon(value[key])]));
      };
      const leaks = (value: any, tenant: string): boolean => {
        if (value == null || typeof value !== 'object') return false;
        if (Array.isArray(value)) return value.some((own) => leaks(own, tenant));
        if (typeof value.own === 'string' && value.own !== 'pub' && value.own !== tenant)
          return true;
        return Object.values(value).some((own) => leaks(own, tenant));
      };
      const dump = async ({ db }: Lab, filter: object) => {
        const read = (name: string) => db.collection(name).find(filter).toArray();
        return JSON.stringify((await Promise.all([read('items'), read('tags')])).map(canon));
      };
      /** The rows of the plain databases; they change only when their own tenant writes. */
      const truths = new Map<string, Promise<string>>();
      const truthOf = (tenant: string) => {
        if (!truths.has(tenant)) truths.set(tenant, dump(plain[tenant]!, {}));
        return truths.get(tenant)!;
      };
      const reseed = async () => {
        truths.clear();
        const rows = random.rows();
        const fill = async (lab: Lab, name: string, own: any[]) => {
          await lab.db.collection(name).deleteMany({});
          await lab.db.collection(name).insertMany(own.map(copy));
        };
        await Promise.all(
          random.COLLECTIONS.flatMap((name) => [
            fill(guarded, name, rows[name]!),
            ...tenants.map((tenant) => {
              const own = rows[name]!.filter((row) => row.own === tenant || row.own === 'pub');
              return fill(plain[tenant]!, name, own);
            }),
          ]),
        );
      };
      const attempt = async (work: () => Promise<any>): Promise<{ value?: any; error?: any }> => {
        try {
          return { value: await work() };
        } catch (error) {
          return { error };
        }
      };

      let compared = 0;
      for (let i = 0; i < COUNT; i++) {
        if (i % 40 === 0) await reseed();
        const tenant = random.pick(tenants);
        const { name, args, run, writes } = random.operation(tenant);
        const useView = random.pick([false, false, true]);
        const info = `operation ${i} of seed ${SEED}, tenant ${tenant}, ${name} ${JSON.stringify(args)}`;

        const view = {
          ...models,
          Item: models.Item.byTenant(tenant),
          Tag: models.Tag.byTenant(tenant),
        };
        const own = await attempt(() =>
          useView
            ? run(view, copy(args))
            : tenancy.runAsTenant(tenant, () => run(models, copy(args))),
        );
        const isRefused = own.error instanceof TenantError;
        if (!isRefused) {
          const lab = plain[tenant]!;
          const truth = await attempt(() => run(lab.models, hand(args, tenant)));
          if (HARMLESS.test(own.error?.message) || HARMLESS.test(truth.error?.message)) {
            await reseed();
            continue;
          }
          expect(own.error?.message && 'error', `${info}: ${own.error?.message}`).toBe(
            truth.error?.message && 'error',
          );
          const result = canon(own.value);
          expect(leaks(result, tenant), `${info} leaks`).toBe(false);
          expect(JSON.stringify(result), info).toBe(JSON.stringify(canon(truth.value)));
          if (JSON.stringify(result).length > 4) compared++;
          if (writes) {
            truths.delete(tenant);
            // By hand, a document can lose its tenant; with the guard it cannot.
            const set = { $set: { tenantId: tenant } };
            await Promise.all(
              ['items', 'tags'].map((own) =>
                lab.db.collection(own).updateMany({ tenantId: null }, set),
              ),
            );
          }
        }
        if (writes || own.error) {
          const lost = { tenantId: { $nin: tenants } };
          expect(await guarded.db.collection('items').countDocuments(lost), info).toBe(0);
          expect(await guarded.db.collection('tags').countDocuments(lost), info).toBe(0);
          await Promise.all(
            tenants.map(async (other) => {
              // A bulkWrite() may be refused after a part of it: never for others.
              if (isRefused && other === tenant) return;
              const rows = await dump(guarded, { tenantId: other });
              expect(rows, `${info}: rows of ${other}`).toBe(await truthOf(other));
            }),
          );
          if (isRefused) await reseed();
        }
      }
      // The test would prove nothing if most results were empty.
      expect(compared).toBeGreaterThan(COUNT / 4);
    },
  );
});
