// The smallest useful setup: two schools in one database.
//
//   npm install mongoose mongoose-tenant-guard
import mongoose, { Schema } from 'mongoose';
import { createTenancy, TenantError } from 'mongoose-tenant-guard';

// tenancy.ts: one tenancy for the whole application.
const tenancy = createTenancy({ field: 'schoolId' });

// student.ts
const studentSchema = new Schema({
  name: { type: String, required: true },
  email: { type: String, unique: true }, // unique inside one school
});
studentSchema.plugin(tenancy.plugin);
const Student = mongoose.model('Student', studentSchema);

async function main(): Promise<void> {
  await mongoose.connect(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/tenant-example');
  tenancy.check(); // An error if a model was forgotten.
  await Student.init(); // Wait for the unique index.

  // The same email in two schools.
  await tenancy.runAsTenant('school-a', () =>
    Student.create({ name: 'Rahim', email: 'student@example.com' }),
  );
  await tenancy.runAsTenant('school-b', () =>
    Student.create({ name: 'Karim', email: 'student@example.com' }),
  );

  const ofA = await tenancy.runAsTenant('school-a', () => Student.find({}));
  console.log(ofA.map((student) => student.name)); // [ 'Rahim' ]

  try {
    await Student.find({}); // No school is set.
  } catch (error) {
    if (error instanceof TenantError) console.log(error.code); // NO_TENANT
  }

  const total = await tenancy.runForAllTenants('monthly report', () => Student.countDocuments({}));
  console.log(total); // 2

  await mongoose.connection.dropCollection('students').catch((error) => {
    if (error instanceof TenantError) console.log(error.code); // NO_TENANT
  });
  await tenancy.runForAllTenants('end of the example', () => mongoose.connection.dropDatabase());
  await mongoose.disconnect();

  if (ofA.length !== 1 || total !== 2) throw new Error('wrong result');
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
