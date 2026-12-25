// Express: one middleware sets the school of the request. The routes do not
// mention it at all.
//
//   npm install express mongoose mongoose-tenant-guard
import type { AddressInfo } from 'node:net';
import express, { type NextFunction, type Request, type Response } from 'express';
import mongoose, { Schema } from 'mongoose';
import { createTenancy } from 'mongoose-tenant-guard';

const tenancy = createTenancy({ field: 'schoolId' });

const studentSchema = new Schema({ name: String, score: Number });
studentSchema.plugin(tenancy.plugin);
const Student = mongoose.model('Student', studentSchema);

/** Stands for your login: a session or a signed token says which school the user belongs to. */
const SESSIONS: Record<string, string> = { 'token-a': 'school-a', 'token-b': 'school-b' };

function setSchool(req: Request, res: Response, next: NextFunction): void {
  // From the login. Never from something the user can change, such as a header "x-school-id".
  const school = SESSIONS[req.headers.authorization ?? ''];
  if (!school) {
    res.sendStatus(401);
    return;
  }
  void tenancy.runAsTenant(school, () => next());
}

const app = express();
app.use(express.json());
app.use(setSchool); // After the body parser and the login, before the routes.

app.get('/students', async (_req, res) => {
  res.json(await Student.find({}).sort('name'));
});
app.post('/students', async (req, res) => {
  res.status(201).json(await Student.create({ name: String(req.body.name) }));
});
app.patch('/students/:id', async (req, res) => {
  // The id of a student of another school finds nothing, so this gives 404.
  const student = await Student.findById(req.params.id);
  if (!student) {
    res.sendStatus(404);
    return;
  }
  student.score = Number(req.body.score);
  res.json(await student.save());
});

async function main(): Promise<void> {
  await mongoose.connect(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/tenant-example');
  tenancy.check();
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/students`;
  const call = async (token: string, path = '', method = 'GET', body?: object) => {
    const headers = { authorization: token, 'content-type': 'application/json' };
    const response = await fetch(url + path, { method, headers, body: JSON.stringify(body) });
    return { status: response.status, body: response.ok ? await response.json() : undefined };
  };

  const rahim = await call('token-a', '', 'POST', { name: 'Rahim' });
  await call('token-b', '', 'POST', { name: 'Karim' });
  const lists = await Promise.all(
    Array.from({ length: 50 }, (_, i) => call(i % 2 ? 'token-a' : 'token-b')),
  );
  const isRight = lists.every(({ body }, i) => {
    return body.length === 1 && body[0].name === (i % 2 ? 'Rahim' : 'Karim');
  });
  const own = await call('token-a', `/${rahim.body._id}`, 'PATCH', { score: 9 });
  const other = await call('token-b', `/${rahim.body._id}`, 'PATCH', { score: 1 });
  const unknown = await call('token-x');
  console.log(isRight, own.status, other.status, unknown.status); // true 200 404 401

  server.close();
  await tenancy.runForAllTenants('end of the example', () => mongoose.connection.dropDatabase());
  await mongoose.disconnect();
  if (!isRight || own.status !== 200 || other.status !== 404 || unknown.status !== 401) {
    throw new Error('wrong result');
  }
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
