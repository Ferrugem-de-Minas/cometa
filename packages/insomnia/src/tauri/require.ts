/**
 * A tiny `require` for code that used Node's require at runtime
 * (script runner's require interceptor, plugin loader). Only bundled modules
 * are available.
 */
import * as assert from 'assert';
import * as buffer from 'buffer';
// @ts-expect-error -- sem tipos; os testes de unidade o carregam com require (insomnia-testing/src/run/run.ts).
import * as chaiJsonSchema from 'chai-json-schema';
import * as constants from 'constants';
import * as crypto from 'crypto';
import * as events from 'events';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import * as punycode from 'punycode';
import * as querystring from 'querystring';
import * as stream from 'stream';
import * as string_decoder from 'string_decoder';
import * as timers from 'timers';
import * as url from 'url';
import * as util from 'util';
import * as vm from 'vm';
import * as zlib from 'zlib';

import fs from './shims/fs';
import fsPromises from './shims/fs-promises';
import os from './shims/os';

const modules: Record<string, unknown> = {
  assert,
  buffer,
  'chai-json-schema': chaiJsonSchema,
  constants,
  crypto,
  events,
  http,
  https,
  path,
  punycode,
  querystring,
  stream,
  string_decoder,
  timers,
  url,
  util,
  vm,
  zlib,
  fs,
  'fs/promises': fsPromises,
  os,
};

export function cometaRequire(id: string): any {
  const name = id.replace(/^node:/, '');
  if (name in modules) {
    const m: any = modules[name];
    return m && m.default && Object.keys(m).length <= 2 ? m.default : m;
  }
  throw new Error(`Cannot find module '${id}'`);
}
cometaRequire.cache = {} as Record<string, unknown>;
cometaRequire.resolve = (id: string) => id;

(globalThis as any).require = cometaRequire;
