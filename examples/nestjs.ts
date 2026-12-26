// NestJS with @nestjs/mongoose. An interceptor sets the school, because it runs
// after the guards, which log the user in.
//
//   npm install @nestjs/common @nestjs/core @nestjs/platform-express @nestjs/mongoose rxjs reflect-metadata mongoose mongoose-tenant-guard
import 'reflect-metadata';
import {
  Body,
  type CallHandler,
  type CanActivate,
  Controller,
  type ExecutionContext,
  Get,
  Injectable,
  Module,
  type NestInterceptor,
  Post,
  Sse,
} from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR, NestFactory } from '@nestjs/core';
import {
  getConnectionToken,
  InjectModel,
  MongooseModule,
  Prop,
  Schema,
  SchemaFactory,
} from '@nestjs/mongoose';
import type { Connection, Model } from 'mongoose';
import { createTenancy } from 'mongoose-tenant-guard';
import { concatMap, interval, map, Observable, take } from 'rxjs';

// tenancy.ts
export const tenancy = createTenancy({ field: 'schoolId' });

// student.schema.ts
@Schema()
export class Student {
  @Prop({ type: String, required: true })
  name!: string;
}
export const StudentSchema = SchemaFactory.createForClass(Student);
StudentSchema.plugin(tenancy.plugin);

// auth.guard.ts: stands for your login.
const SESSIONS: Record<string, string> = { 'token-a': 'school-a', 'token-b': 'school-b' };
@Injectable()
export class AuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    request.school = SESSIONS[request.headers.authorization];
    return request.school !== undefined;
  }
}

// tenant.interceptor.ts: passes on every value, because a stream has more than one.
@Injectable()
export class TenantInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const { school } = context.switchToHttp().getRequest();
    return new Observable((subscriber) => {
      const handle = () => subscriber.add(next.handle().subscribe(subscriber));
      tenancy.runAsTenant(school, handle).catch((error) => subscriber.error(error));
    });
  }
}

// students.controller.ts
@Controller('students')
export class StudentsController {
  constructor(@InjectModel(Student.name) private readonly students: Model<Student>) {}

  @Get()
  list(): Promise<Student[]> {
    return this.students.find({}).exec();
  }

  @Post()
  create(@Body() body: { name: string }): Promise<Student> {
    return this.students.create({ name: String(body.name) });
  }

  // Sends the names three times, as a stream.
  @Sse('live')
  live(): Observable<{ data: string }> {
    return interval(50).pipe(
      take(3),
      concatMap(() => this.list()),
      map((students) => ({ data: students.map(({ name }) => name).join() })),
    );
  }
}

// app.module.ts
@Module({
  imports: [
    MongooseModule.forRoot(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/tenant-example'),
    MongooseModule.forFeature([{ name: Student.name, schema: StudentSchema }]),
  ],
  controllers: [StudentsController],
  providers: [
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_INTERCEPTOR, useClass: TenantInterceptor },
  ],
})
export class AppModule {}

async function main(): Promise<void> {
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0, '127.0.0.1');
  tenancy.check(); // After all modules have made their models.

  const url = `${await app.getUrl()}/students`;
  const call = async (token: string, body?: object) => {
    const headers = { authorization: token, 'content-type': 'application/json' };
    const method = body ? 'POST' : 'GET';
    const response = await fetch(url, { method, headers, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  await call('token-a', { name: 'Rahim' });
  await call('token-b', { name: 'Karim' });
  const lists = await Promise.all(
    Array.from({ length: 50 }, (_, i) => call(i % 2 ? 'token-a' : 'token-b')),
  );
  const isRight = lists.every(({ body }, i) => {
    return body.length === 1 && body[0].name === (i % 2 ? 'Rahim' : 'Karim');
  });
  const unknown = await call('token-x');
  const live = await fetch(`${url}/live`, { headers: { authorization: 'token-a' } });
  const names = [...(await live.text()).matchAll(/data: (.*)/g)].map(([, name]) => name);

  const connection = app.get<Connection>(getConnectionToken());
  await tenancy.runForAllTenants('end of the example', () => connection.dropDatabase());
  await app.close();
  if (!isRight || unknown.status !== 403 || names.join() !== 'Rahim,Rahim,Rahim')
    throw new Error('wrong result');
  console.log('nestjs example ok');
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
