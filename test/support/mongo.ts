/**
 * Mongoose and MongoDB for the tests. Every call of open() gives a new Mongoose
 * instance and a database of its own, so test files can run at the same time and
 * each can have its own tenancy.
 */
import mongoose from 'mongoose';
import { afterAll, expect } from 'vitest';
import { TenantError, type TenantErrorCode } from '../../src';

/** The server; from docker-compose.yml, or MTG_MONGODB_URI. */
export const SERVER =
  process.env.MTG_MONGODB_URI ?? 'mongodb://127.0.0.1:27608/?directConnection=true';

/** The major version of Mongoose that is tested. */
export const MAJOR = Number(mongoose.version.split('.')[0]);

/** The version of Mongoose that is tested, for example "7.0". */
export const MINOR = mongoose.version.split('.').slice(0, 2).join('.');

/** No indexes or collections in the background, except where a test wants them. */
export const QUIET = { autoIndex: false, autoCreate: false };

export const uri = (database: string) => {
  const url = new URL(SERVER);
  url.pathname = `/${database}`;
  return url.href;
};

export interface Lab {
  /** A Mongoose instance; `any` because the types of four major versions differ. */
  m: any;
  /** The database, through the driver and past the guard. */
  db: any;
  /** The name of the database. */
  name: string;
  /** Connects the default connection of the instance. */
  connect(): Promise<void>;
}

const cleanups: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
});

let count = 0;

/** A new Mongoose instance with an empty database. */
export async function open({ connect = true } = {}): Promise<Lab> {
  const m: any = new (mongoose as any).Mongoose();
  m.set('strictQuery', false);
  const name = `mtg_${process.pid}_${process.env.VITEST_POOL_ID ?? 0}_${Date.now().toString(36)}_${count++}`;
  const client = new (mongoose as any).mongo.MongoClient(uri(name));
  await client.connect();
  const db = client.db(name);
  cleanups.push(async () => {
    await m.disconnect();
    await db.dropDatabase();
    await client.close();
  });
  const lab = { m, db, name, connect: () => m.connect(uri(name), QUIET) };
  if (connect) await lab.connect();
  return lab;
}

/** The names of documents, sorted: "A1,A2". */
export const names = (documents: { name?: string | null }[]) =>
  documents
    .map((document) => document.name)
    .sort()
    .join();

/** Expects that the guard refuses something, thrown or as a rejected promise. */
export async function refused(work: () => unknown, code?: TenantErrorCode): Promise<TenantError> {
  let error: any;
  let result: any;
  try {
    result = await work();
  } catch (caught) {
    error = caught;
  }
  if (!error) expect.fail(`not refused, but gave ${JSON.stringify(result)}`);
  if (!(error instanceof TenantError)) throw error;
  if (code) expect(error.code).toBe(code);
  return error;
}

/** Update options that a pipeline update needs since Mongoose 9. */
export const PIPELINE_UPDATE = { updatePipeline: true };
