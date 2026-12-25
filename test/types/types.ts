/**
 * Compiled by scripts/check-types.mjs against the built declarations, with every
 * supported Mongoose, as an ES module and as CommonJS. It is never run.
 */
import mongoose, { type HydratedDocument, Schema, Types } from 'mongoose';
import {
  createTenancy,
  type IndexProblem,
  type Tenancy,
  type TenancyOptions,
  TenantError,
  type TenantErrorCode,
  type TenantId,
} from 'mongoose-tenant-guard';

const options: TenancyOptions = { field: 'schoolId', idType: 'objectId' };
const tenancy: Tenancy = createTenancy(options);
createTenancy();

interface Student {
  name: string;
  score?: number;
}
const schema = new Schema<Student>({
  name: { type: String, unique: true },
  score: { type: Number, unique: true, tenantUnique: false },
});
schema.plugin(tenancy.plugin);
schema.index({ name: 1, score: 1 }, { unique: true });
// As the README says: written directly in the call, it does not compile.
const overAll = { unique: true, tenantUnique: false };
schema.index({ score: 1 }, overAll);
const StudentModel = mongoose.model<Student>('Student', schema);
const Country = mongoose.model('Country', new Schema({ name: String }));

export async function use(): Promise<void> {
  const ids: TenantId[] = ['a', 1, new Types.ObjectId()];

  // A query is awaited inside: the result is the documents, not the query.
  const found = await tenancy.runAsTenant(ids[0]!, () => StudentModel.find({}));
  const first: HydratedDocument<Student> | undefined = found[0];
  const name: string | undefined = first?.name;
  const count: number = await tenancy.runForAllTenants('report', () =>
    StudentModel.countDocuments({}),
  );
  const nothing: void = await tenancy.runAsTenant('a', () => undefined);
  const text: string = await tenancy.runAsTenant('a', async () => 'x');

  // The view has the type of the model.
  const one = await tenancy.byTenant(StudentModel, 'a').findOne({ name: 'x' });
  const score: number | undefined = one?.score;

  tenancy.shared(Country, 'plans');
  tenancy.check();
  const problems: IndexProblem[] = await tenancy.checkIndexes();
  const tenant: TenantId | undefined = tenancy.currentTenant();

  try {
    await StudentModel.find({});
  } catch (error) {
    if (error instanceof TenantError) {
      const code: TenantErrorCode = error.code;
      if (code === 'NO_TENANT') throw error;
      // @ts-expect-error not a code
      if (code === 'NOPE') throw error;
    }
  }

  // @ts-expect-error a reason is needed
  await tenancy.runForAllTenants(() => 1);
  // @ts-expect-error an object from a query string is not an id
  await tenancy.runAsTenant({ $ne: null }, () => 1);
  // @ts-expect-error the type of the id is one of three
  createTenancy({ idType: 'uuid' });
  void [name, count, nothing, text, score, problems, tenant];
}
