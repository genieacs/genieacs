import * as vm from "node:vm";
import seedrandom from "seedrandom";
import * as device from "./device.ts";
import * as extensions from "./extensions.ts";
import * as logger from "./logger.ts";
import * as scheduling from "./scheduling.ts";
import Path from "./common/path.ts";
import Expression from "./common/expression.ts";
import * as localCache from "./cwmp/local-cache.ts";
import {
  buildRngSeed,
  deriveCredentialHash,
  resolveCredentialsSecretSync,
  resolveRandomSeedSync,
} from "./credentials.ts";
import {
  Attributes,
  Fault,
  SessionContext,
  ScriptResult,
  Declaration,
  Clear,
} from "./types.ts";
import * as config from "./config.ts";

// Used for throwing to exit user script and commit
const COMMIT = Symbol();

// Used to execute extensions and restart
const EXT = Symbol();

const UNDEFINED: undefined = undefined;

const context = vm.createContext(undefined, { microtaskMode: "afterEvaluate" });

interface SandboxState {
  sessionContext: SessionContext;
  revision: number;
  maxRevision: number;
  uncommitted: boolean;
  declarations: Declaration[];
  extensions: Record<string, string[]>;
  clear: Clear[];
  rng: seedrandom.PRNG | null;
  extCounter: number;
}

let state: SandboxState;

const runningExtensions = new WeakMap<
  SessionContext,
  Map<string, Promise<Fault>>
>();
function runExtension(
  sessionContext: SessionContext,
  key: string,
  extCall: string[],
): Promise<Fault> {
  let re = runningExtensions.get(sessionContext);
  if (!re) {
    re = new Map<string, Promise<Fault>>();
    runningExtensions.set(sessionContext, re);
  }

  let prom = re.get(key);
  if (prom == null) {
    re.set(
      key,
      (prom = new Promise((resolve, reject) => {
        extensions
          .run(extCall)
          .then(({ fault, value }) => {
            re.delete(key);
            if (!fault) sessionContext.extensionsCache[key] = value;
            resolve(fault);
          })
          .catch(reject);
      })),
    );
  }

  return prom;
}

class SandboxDate {
  public constructor(
    ...argumentList: [
      number?,
      number?,
      number?,
      number?,
      number?,
      number?,
      number?,
    ]
  ) {
    if (argumentList.length)
      return new (Date as new (...a: unknown[]) => Date)(...argumentList);

    return new Date(state.sessionContext.timestamp);
  }

  public static now(
    intervalOrCron?: number | string,
    variance?: number,
  ): number {
    let t = state.sessionContext.timestamp;

    if (typeof intervalOrCron === "number") {
      if (variance == null) variance = intervalOrCron;

      let offset = 0;
      if (variance)
        offset = scheduling.variance(state.sessionContext.deviceId, variance);

      t = scheduling.interval(t, intervalOrCron, offset);
    } else if (typeof intervalOrCron === "string") {
      let offset = 0;
      if (variance)
        offset = scheduling.variance(state.sessionContext.deviceId, variance);
      const cron = scheduling.parseCron(intervalOrCron);
      t = scheduling.cron(t, cron, offset)[0];
    } else if (intervalOrCron) {
      throw new Error("Invalid Date.now() argument");
    }

    return t;
  }

  public static parse(dateString: string): number {
    return Date.parse(dateString);
  }

  public static UTC(
    ...args: [number, number?, number?, number?, number?, number?, number?]
  ): number {
    return Date.UTC(...args);
  }
}

function configString(
  key: string,
  resolveEnv: (fromDb: string) => string,
): string {
  const fromDb = localCache.getConfig(
    state.sessionContext.cacheSnapshot,
    key,
    "",
    (e) => {
      if (e instanceof Expression.Literal) return e;
      return new Expression.Literal("");
    },
  );
  return resolveEnv(typeof fromDb === "string" ? fromDb : "");
}

function hashCredential(...parts: unknown[]): string {
  const secret = configString(
    "cwmp.credentialsSecret",
    resolveCredentialsSecretSync,
  );
  if (!secret)
    throw new Error(
      "HASH_CREDENTIAL requires CWMP_CREDENTIALS_SECRET or cwmp.credentialsSecret",
    );
  return deriveCredentialHash(secret, ...parts.map((p) => String(p ?? "")));
}

function random(): number {
  if (!state.rng) {
    const randomSeed = configString("cwmp.randomSeed", resolveRandomSeedSync);
    state.rng = seedrandom(
      buildRngSeed(state.sessionContext.deviceId, randomSeed),
    );
  }

  return state.rng();
}

/** Replace the PRNG seed entirely (legacy behavior). */
random.seed = function (s: string) {
  state.rng = seedrandom(String(s ?? ""));
};

/**
 * Reseed using device ID, optional CWMP_RANDOM_SEED, and extra material.
 * Prefer this when the sequence should stay device-bound.
 */
random.seedCombine = function (extra: string) {
  const randomSeed = configString("cwmp.randomSeed", resolveRandomSeedSync);
  state.rng = seedrandom(
    buildRngSeed(
      state.sessionContext.deviceId,
      randomSeed,
      String(extra ?? ""),
    ),
  );
};

class ParameterWrapper {
  public constructor(
    path: Path,
    attributes: Iterable<string>,
    unpacked?: Path[],
    unpackedRevision?: number,
  ) {
    for (const attrName of attributes) {
      Object.defineProperty(this, attrName, {
        get: function () {
          if (state.uncommitted) commit();

          if (!unpacked || state.revision !== unpackedRevision) {
            unpackedRevision = state.revision;
            unpacked = device.unpack(
              state.sessionContext.deviceData,
              path,
              state.revision,
            );
          }

          if (!unpacked.length) return UNDEFINED;

          const attr = state.sessionContext.deviceData.attributes.get(
            unpacked[0],
            state.revision,
          )?.[attrName as keyof Attributes];

          if (!attr) return UNDEFINED;

          return attr[1];
        },
      });
    }

    Object.defineProperty(this, "path", {
      get: function () {
        if (state.uncommitted) commit();

        if (!unpacked || state.revision !== unpackedRevision) {
          unpackedRevision = state.revision;
          unpacked = device.unpack(
            state.sessionContext.deviceData,
            path,
            state.revision,
          );
        }

        if (!unpacked.length) return UNDEFINED;

        return unpacked[0].toString();
      },
    });

    Object.defineProperty(this, "size", {
      get: function () {
        if (state.uncommitted) commit();

        if (!unpacked || state.revision !== unpackedRevision) {
          unpackedRevision = state.revision;
          unpacked = device.unpack(
            state.sessionContext.deviceData,
            path,
            state.revision,
          );
        }

        if (!unpacked.length) return UNDEFINED;

        return unpacked.length;
      },
    });

    (this as any)[Symbol.iterator] = function* () {
      if (state.uncommitted) commit();

      if (!unpacked || state.revision !== unpackedRevision) {
        unpackedRevision = state.revision;
        unpacked = device.unpack(
          state.sessionContext.deviceData,
          path,
          state.revision,
        );
      }

      for (const p of unpacked)
        yield new ParameterWrapper(p, attributes, [p], state.revision);
    };
  }
}

function declare(
  path: string,
  timestamps: { [attr: string]: number },
  values: { [attr: string]: any },
): ParameterWrapper {
  state.uncommitted = true;
  if (!timestamps) timestamps = {};

  if (!values) values = {};

  const parsedPath = Path.parse(path);

  const declaration: Declaration = {
    path: parsedPath,
    pathGet: 1,
    pathSet: undefined,
    attrGet: undefined,
    attrSet: undefined,
    defer: true,
  };

  const attrs = new Set<string>();

  for (const [attrName, attrValue] of Object.entries(values)) {
    if (attrName === "path") {
      declaration.pathSet = attrValue;
    } else {
      attrs.add(attrName);
      if (!declaration.attrGet) declaration.attrGet = {};
      if (!declaration.attrSet) declaration.attrSet = {};
      (declaration.attrGet as Record<string, number>)[attrName] = 1;
      if (attrName === "value" && !Array.isArray(values.value))
        declaration.attrSet.value = [values.value];
      else
        (declaration.attrSet as Record<string, unknown>)[attrName] =
          values[attrName];
    }
  }

  for (const [attrName, attrTimestamp] of Object.entries(timestamps)) {
    if (!(attrTimestamp >= 1)) continue;
    if (attrName === "path") {
      declaration.pathGet = attrTimestamp;
    } else {
      attrs.add(attrName);
      if (!declaration.attrGet) declaration.attrGet = {};
      (declaration.attrGet as Record<string, number>)[attrName] = attrTimestamp;
    }
  }

  state.declarations.push(declaration);

  return new ParameterWrapper(parsedPath, attrs);
}

function clear(
  path: string,
  timestamp: number,
  attributes?: Record<string, number>,
): void {
  state.uncommitted = true;

  if (state.revision === state.maxRevision) {
    const parsed = Path.parse(path);
    if (parsed.alias) throw new Error("clear() does not support alias paths");
    state.clear.push([parsed, timestamp, attributes]);
  }
}

function commit(): void {
  ++state.revision;
  state.uncommitted = false;

  if (state.revision === state.maxRevision + 1) {
    for (const d of state.declarations) d.defer = false;
    throw COMMIT;
  } else if (state.revision > state.maxRevision + 1) {
    throw new Error(
      "Declare function should not be called from within a try/catch block",
    );
  }
}

function ext(...args: unknown[]): any {
  ++state.extCounter;
  const extCall = args.map(String);
  const key = `${state.revision}: ${JSON.stringify(extCall)}`;

  if (key in state.sessionContext.extensionsCache)
    return state.sessionContext.extensionsCache[key];

  state.extensions[key] = extCall;
  throw EXT;
}

function log(msg: string, meta: Record<string, unknown>): void {
  if (state.revision === state.maxRevision && state.extCounter >= 0) {
    const details = Object.assign({}, meta, {
      sessionContext: state.sessionContext,
      message: `Script: ${msg}`,
    });

    delete details["hostname"];
    delete details["pid"];
    delete details["name"];
    delete details["version"];
    delete details["deviceId"];
    delete details["remoteAddress"];

    logger.accessInfo(details);
  }
}

Object.defineProperty(context, "Date", { value: SandboxDate });
Object.defineProperty(context, "declare", { value: declare });
Object.defineProperty(context, "clear", { value: clear });
Object.defineProperty(context, "commit", { value: commit });
Object.defineProperty(context, "ext", { value: ext });
Object.defineProperty(context, "log", { value: log });
Object.defineProperty(context, "HASH_CREDENTIAL", { value: hashCredential });

// Monkey-patch Math.random() to make it deterministic
context.random = random;
vm.runInContext("Math.random = random;", context);
delete context.random;

function errorToFault(err: unknown): Fault {
  if (!(err instanceof Error) || !err.name)
    return { code: "script", message: `${err}` };

  const fault: Fault = {
    code: `script.${err.name}`,
    message: err.message,
    detail: {
      name: err.name,
      message: err.message,
    },
  };

  if (err.stack) {
    const detail = fault.detail as { stack?: string };
    detail.stack = err.stack;
    // Trim the stack trace at the self-executing anonymous wrapper function
    const stackTrimIndex = detail.stack.match(
      /\s+at\s[^\s]+\s+at\s[^\s]+\s\(vm\.js.+\)/,
    );
    if (stackTrimIndex) {
      detail.stack = detail.stack.slice(0, stackTrimIndex.index);
    }
  }

  return fault;
}

export async function run(
  script: vm.Script,
  globals: Record<string, unknown>,
  sessionContext: SessionContext,
  startRevision: number,
  maxRevision: number,
  extCounter = 0,
): Promise<ScriptResult> {
  state = {
    sessionContext: sessionContext,
    revision: startRevision,
    maxRevision: maxRevision,
    uncommitted: false,
    declarations: [],
    extensions: {},
    clear: [],
    rng: null,
    extCounter: extCounter,
  };

  for (const n of Object.keys(context)) delete context[n];

  Object.assign(context, globals);

  let ret, status;

  try {
    ret = script.runInContext(context, {
      displayErrors: false,
      timeout: Math.max(50, config.get("SCRIPT_TIMEOUT") as number),
    });
    status = 0;
  } catch (err) {
    if (err === COMMIT) {
      status = 1;
    } else if (err === EXT) {
      status = 2;
    } else {
      return {
        fault: errorToFault(err),
        clear: null,
        declare: null,
        done: false,
        returnValue: null,
      };
    }
  }

  const _state = state;
  let fault: Fault | undefined;

  await Promise.all(
    Object.entries(_state.extensions).map(async ([k, v]) => {
      fault = (await runExtension(_state.sessionContext, k, v)) || fault;
    }),
  );

  if (fault) {
    return {
      fault: fault,
      clear: null,
      declare: null,
      done: false,
      returnValue: null,
    };
  }

  if (status === 2) {
    return run(
      script,
      globals,
      sessionContext,
      startRevision,
      maxRevision,
      extCounter - _state.extCounter,
    );
  }

  return {
    fault: null,
    clear: _state.clear,
    declare: _state.declarations,
    done: status === 0,
    returnValue: ret,
  };
}
