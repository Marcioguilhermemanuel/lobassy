import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { connectDatabase, disconnectDatabase } from './infrastructure/database/prisma.js';
import { bootstrapAdminUseCase } from './modules/auth/application/bootstrap-admin.use-case.js';
import { AppError } from './shared/errors/index.js';

export async function runBootstrapAdminCli(params?: {
  argv?: readonly string[] | undefined;
  env?: Record<string, string | undefined> | undefined;
}): Promise<number> {
  const args = params?.argv ?? process.argv.slice(2);
  if (args.length > 0) {
    process.stderr.write(
      JSON.stringify({
        level: 'error',
        time: Date.now(),
        name: 'admin-bootstrap',
        msg: 'CLI arguments are not accepted. Provide INITIAL_ADMIN_EMAIL, INITIAL_ADMIN_PASSWORD, and INITIAL_ADMIN_NAME via environment variables.',
      }) + '\n',
    );
    return 1;
  }

  let dbConnected = false;
  try {
    await connectDatabase();
    dbConnected = true;

    await bootstrapAdminUseCase.executeFromEnv(params?.env ?? process.env);
    return 0;
  } catch (err: unknown) {
    const safeMessage =
      err instanceof AppError
        ? err.message
        : err instanceof Error
          ? err.message
          : 'Unexpected bootstrap error';
    process.stderr.write(
      JSON.stringify({
        level: 'error',
        time: Date.now(),
        name: 'admin-bootstrap',
        msg: 'Admin bootstrap failed',
        errorCode: err instanceof AppError ? err.code : 'ADMIN_BOOTSTRAP_FAILED',
        errorMessage: safeMessage,
      }) + '\n',
    );
    return 1;
  } finally {
    if (dbConnected) {
      await disconnectDatabase();
    }
  }
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  void runBootstrapAdminCli().then((exitCode) => {
    process.exit(exitCode);
  });
}
