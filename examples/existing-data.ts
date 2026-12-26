// An application that already has data: give every old document its tenant, and
// replace the unique indexes. Run it once, before the new version of your code.
//
//   npm install mongoose mongoose-tenant-guard
import mongoose, { Schema } from 'mongoose';
import { createTenancy } from 'mongoose-tenant-guard';

const tenancy = createTenancy({ field: 'schoolId' });

const studentSchema = new Schema({ name: String, email: { type: String, unique: true } });
studentSchema.plugin(tenancy.plugin);
// Without autoIndex, Mongoose changes no index before you say so.
const Student = mongoose.model('Student', studentSchema.set('autoIndex', false));

async function main(): Promise<void> {
  await mongoose.connect(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/tenant-example');
  await seedOldData();

  // 1. Documents without a tenant: nobody would see them any more.
  await tenancy.runForAllTenants('add the school to old students', async () => {
    // The collection, not the model: hooks and add-ons, such as soft delete, cannot hide a document there.
    const old = Student.collection;
    const missing = { schoolId: null }; // no such field, or null in it
    console.log(await old.countDocuments(missing)); // 2
    await old.updateMany(missing, { $set: { schoolId: 'school-a' } });
    console.log(await old.countDocuments(missing)); // 0
  });

  // 2. The old index says "one email in the whole database".
  for (const { problem, collection, name, fields } of await tenancy.checkIndexes()) {
    console.log(problem, collection, name ?? fields);
    // global students email_1
    // missing students { schoolId: 1, email: 1 }
  }
  await Student.syncIndexes(); // Drops the old index and creates the new one.
  const left = await tenancy.checkIndexes();
  console.log(left); // []

  const students = await tenancy.runAsTenant('school-a', () => Student.find({}));
  await tenancy.runForAllTenants('end of the example', () => mongoose.connection.dropDatabase());
  await mongoose.disconnect();
  if (left.length > 0 || students.length !== 2) throw new Error('wrong result');
}

/** What the old version of the application has stored. */
async function seedOldData(): Promise<void> {
  const old = mongoose.connection.getClient().db(mongoose.connection.name).collection('students');
  await old.createIndex({ email: 1 }, { unique: true });
  await old.insertMany([
    { name: 'Rahim', email: 'rahim@example.com' },
    { name: 'Karim', email: 'karim@example.com', schoolId: null },
  ]);
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
