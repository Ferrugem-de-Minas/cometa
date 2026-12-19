/*
 * Cometa: port of Insomnia's main/ipc/grpc.ts (Apache License 2.0, Copyright Kong Inc.).
 *
 * Loading .proto files and converting messages between JSON and protobuf works as upstream, with
 * @grpc/proto-loader and protobufjs. Instead of @grpc/grpc-js, which needs Node's http2 module,
 * the bytes travel through the Rust gRPC transport (src-tauri/src/grpc.rs).
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  AnyDefinition,
  EnumTypeDefinition,
  MessageTypeDefinition,
  PackageDefinition,
  ServiceDefinition,
} from '@grpc/proto-loader';
import * as protoLoader from '@grpc/proto-loader';
import * as protobuf from 'protobufjs';
import * as Descriptor from 'protobufjs/ext/descriptor';

import { version } from '../../../package.json';
import type { RenderedGrpcRequest, RenderedGrpcRequestBody } from '../../common/render';
import { mockRequestMethods } from '../../main/ipc/automock';
import * as models from '../../models';
import type { GrpcRequest, GrpcRequestHeader } from '../../models/grpc-request';
import { writeProtoFile } from '../../network/grpc/write-proto-file';
import { invariant } from '../../utils/invariant';
import { emitToRenderer } from '../shims/electron';

export type GrpcMethodType = 'unary' | 'server' | 'client' | 'bidi';

export interface GrpcMethodInfo {
  type: GrpcMethodType;
  fullPath: string;
  example?: Record<string, any>;
}

export interface GrpcIpcRequestParams {
  request: RenderedGrpcRequest;
  clientCert?: string;
  clientKey?: string;
  caCertificate?: string;
  rejectUnauthorized: boolean;
}

export interface GrpcIpcMessageParams {
  requestId: string;
  body: RenderedGrpcRequestBody;
}

interface MethodDefs {
  path: string;
  requestStream: boolean;
  responseStream: boolean;
  requestSerialize: (value: any) => Buffer;
  responseDeserialize: (value: Buffer) => any;
  example?: Record<string, any>;
}

const grpcOptions = {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
};

// Methods of the calls that are running, so incoming bytes can be decoded.
const activeCalls = new Map<string, MethodDefs>();

let listening = false;
function ensureListener() {
  if (listening) {
    return;
  }
  listening = true;
  listen<any>('grpc-event', ({ payload }) => onEvent(payload));
}

function toError(payload: any): Error {
  const error: any = new Error(payload.message || payload.details || 'gRPC error');
  error.code = payload.code;
  error.details = payload.details;
  return error;
}

function onEvent(e: any) {
  const id: string = e.id;
  switch (e.kind) {
    case 'start':
      emitToRenderer('grpc.start', id);
      break;
    case 'data': {
      const method = activeCalls.get(id);
      if (!method) {
        return;
      }
      try {
        const value = method.responseDeserialize(Buffer.from(e.data, 'base64'));
        emitToRenderer('grpc.data', id, value);
      } catch (err) {
        emitToRenderer('grpc.error', id, err);
      }
      break;
    }
    case 'status':
      emitToRenderer('grpc.status', id, { code: e.code, details: e.details, metadata: e.metadata || {} });
      break;
    case 'error':
      emitToRenderer('grpc.error', id, toError(e));
      break;
    case 'end':
      activeCalls.delete(id);
      emitToRenderer('grpc.end', id);
      break;
  }
}

const loadMethodsFromFilePath = async (filePath: string, includeDirs: string[]): Promise<MethodDefs[]> => {
  const definition = await protoLoader.load(filePath, {
    ...grpcOptions,
    includeDirs,
  });
  return getMethodsFromPackageDefinition(definition);
};

const loadMethods = async (protoFileId: string): Promise<GrpcMethodInfo[]> => {
  const protoFile = await models.protoFile.getById(protoFileId);
  invariant(protoFile, `Proto file ${protoFileId} not found`);
  const { filePath, dirs } = await writeProtoFile(protoFile);
  const methods = await loadMethodsFromFilePath(filePath, dirs);
  return methods.map(method => ({
    type: getMethodType(method),
    fullPath: method.path,
  }));
};

const metadataPairs = (metadata: GrpcRequestHeader[]): [string, string][] =>
  (metadata || []).filter(m => !m.disabled && m.name).map(m => [m.name, m.value]);

const tlsOptions = (o: { rejectUnauthorized: boolean; clientCert?: string; clientKey?: string; caCertificate?: string }) => ({
  rejectUnauthorized: o.rejectUnauthorized,
  caCertificate: o.caCertificate || null,
  clientCert: o.clientCert || null,
  clientKey: o.clientKey || null,
});

const descriptorRootFromFiles = (files: string[]) => {
  const descriptorSet: any = (Descriptor as any).FileDescriptorSet.create();
  descriptorSet.file = files.map(b64 => (Descriptor as any).FileDescriptorProto.decode(Buffer.from(b64, 'base64')));
  return (protobuf.Root as any).fromDescriptor(descriptorSet) as protobuf.Root;
};

const getMethodsFromReflectionServer = async (reflectionApi: GrpcRequest['reflectionApi']): Promise<MethodDefs[]> => {
  const { url, module, apiKey } = reflectionApi;
  const set = await invoke<string | null>('grpc_buf_reflection', {
    url,
    module,
    apiKey: apiKey || '',
    userAgent: `cometa/${version}`,
  });
  if (!set) {
    return [];
  }
  const packageDefinition = protoLoader.loadFileDescriptorSetFromBuffer(Buffer.from(set, 'base64'));
  const methodDefs: MethodDefs[] = [];
  for (const definition of Object.values(packageDefinition)) {
    const serviceDefinition = asServiceDefinition(definition);
    if (serviceDefinition === null) {
      continue;
    }
    methodDefs.push(...(Object.values(serviceDefinition) as MethodDefs[]));
  }
  return methodDefs;
};

const getMethodsFromReflection = async (
  host: string,
  metadata: GrpcRequestHeader[],
  rejectUnauthorized: boolean,
  reflectionApi: GrpcRequest['reflectionApi'],
  clientCert?: string,
  clientKey?: string,
  caCertificate?: string,
): Promise<MethodDefs[]> => {
  if (reflectionApi.enabled) {
    return getMethodsFromReflectionServer(reflectionApi);
  }
  const services = await invoke<{ service: string; files: string[] }[]>('grpc_reflection', {
    options: {
      url: host,
      metadata: metadataPairs(metadata),
      tls: tlsOptions({ rejectUnauthorized, clientCert, clientKey, caCertificate }),
    },
  });
  return services.flatMap(({ service, files }) => {
    try {
      console.log('[grpc] loading service from reflection:', service);
      const root = descriptorRootFromFiles(files);
      const fullService = root.lookupService(service);
      const mockedRequestMethods = mockRequestMethods(fullService);
      const descriptorMessage = (root as any).toDescriptor('proto3');
      const packageDefinition = protoLoader.loadFileDescriptorSetFromObject(descriptorMessage, {});
      const serviceDefinition = asServiceDefinition(packageDefinition[service]);
      invariant(serviceDefinition, `'${service}' was not a valid ServiceDefinition`);
      return (Object.values(serviceDefinition) as MethodDefs[]).map(m => {
        const methodName = Object.keys(mockedRequestMethods).find(name => m.path.endsWith(`/${name}`));
        if (!methodName) {
          return m;
        }
        return { ...m, example: mockedRequestMethods[methodName]().plain };
      });
    } catch (e) {
      console.error(e);
      return [];
    }
  });
};

export const loadMethodsFromReflection = async (options: {
  url: string;
  metadata: GrpcRequestHeader[];
  rejectUnauthorized: boolean;
  reflectionApi: GrpcRequest['reflectionApi'];
  clientCert?: string;
  clientKey?: string;
  caCertificate?: string;
}): Promise<GrpcMethodInfo[]> => {
  invariant(options.url, 'gRPC request url not provided');
  const methods = await getMethodsFromReflection(
    options.url,
    options.metadata,
    options.rejectUnauthorized,
    options.reflectionApi,
    options.clientCert,
    options.clientKey,
    options.caCertificate,
  );
  return methods.map(method => ({
    type: getMethodType(method),
    fullPath: method.path,
    example: method.example,
  }));
};

export const getMethodType = ({ requestStream, responseStream }: any): GrpcMethodType => {
  if (requestStream && responseStream) {
    return 'bidi';
  }
  if (requestStream) {
    return 'client';
  }
  if (responseStream) {
    return 'server';
  }
  return 'unary';
};

const getSelectedMethod = async (request: GrpcRequest, ipcParams: GrpcIpcRequestParams): Promise<MethodDefs | undefined> => {
  if (request.protoFileId) {
    const protoFile = await models.protoFile.getById(request.protoFileId);
    invariant(protoFile?.protoText, `No proto file found for gRPC request ${request._id}`);
    const { filePath, dirs } = await writeProtoFile(protoFile);
    const methods = await loadMethodsFromFilePath(filePath, dirs);
    invariant(methods, 'No methods found');
    return methods.find(c => c.path === request.protoMethodName);
  }
  const settings = await models.settings.getOrCreate();
  const methods = await getMethodsFromReflection(
    request.url,
    request.metadata,
    settings.validateSSL,
    request.reflectionApi,
    ipcParams.clientCert,
    ipcParams.clientKey,
    ipcParams.caCertificate,
  );
  invariant(methods, 'No reflection methods found');
  return methods.find(c => c.path === request.protoMethodName);
};

const getMethodsFromPackageDefinition = (packageDefinition: PackageDefinition): MethodDefs[] =>
  Object.values(packageDefinition)
    .filter(isServiceDefinition)
    .flatMap(Object.values) as MethodDefs[];

const isServiceDefinition = (definition: AnyDefinition): definition is ServiceDefinition => !!asServiceDefinition(definition);

const asServiceDefinition = (definition: AnyDefinition): ServiceDefinition | null => {
  if (!definition || isMessageDefinition(definition) || isEnumDefinition(definition)) {
    return null;
  }
  return definition;
};
const isMessageDefinition = (definition: AnyDefinition): definition is MessageTypeDefinition =>
  (definition as MessageTypeDefinition).format === 'Protocol Buffer 3 DescriptorProto';
const isEnumDefinition = (definition: AnyDefinition): definition is EnumTypeDefinition =>
  (definition as EnumTypeDefinition).format === 'Protocol Buffer 3 EnumDescriptorProto';

const encode = (method: MethodDefs, text: string | undefined) => {
  const messageBody = JSON.parse(text || '');
  return Buffer.from(method.requestSerialize(messageBody)).toString('base64');
};

const start = (ipcParams: GrpcIpcRequestParams) => {
  ensureListener();
  const { request, rejectUnauthorized, clientCert, clientKey, caCertificate } = ipcParams;
  getSelectedMethod(request, ipcParams)
    .then(async method => {
      if (!method) {
        emitToRenderer('grpc.error', request._id, new Error(`The gRPC method ${request.protoMethodName} could not be found`));
        return;
      }
      if (!request.url) {
        emitToRenderer('grpc.error', request._id, new Error('URL not specified'));
        return;
      }
      const methodType = getMethodType(method);
      let message: string | null = null;
      try {
        if (methodType === 'unary' || methodType === 'server') {
          message = encode(method, request.body.text);
        }
      } catch (error) {
        emitToRenderer('grpc.error', request._id, error);
        return;
      }
      activeCalls.set(request._id, method);
      await invoke('grpc_start', {
        options: {
          requestId: request._id,
          url: request.url,
          path: method.path,
          methodType,
          metadata: metadataPairs(request.metadata),
          message,
          tls: tlsOptions({ rejectUnauthorized, clientCert, clientKey, caCertificate }),
        },
      });
      models.stats.incrementExecutedRequests();
    })
    .catch(error => {
      emitToRenderer('grpc.error', request._id, error);
    });
};

const sendMessage = ({ body, requestId }: GrpcIpcMessageParams) => {
  const method = activeCalls.get(requestId);
  try {
    invariant(method, 'The stream is not open');
    const data = encode(method, body.text);
    invoke('grpc_send', { requestId, data }).catch(err => {
      console.error('[gRPC] Error when writing to stream', err);
    });
  } catch (error) {
    emitToRenderer('grpc.error', requestId, error);
  }
};

const commit = (requestId: string): void => {
  invoke('grpc_commit', { requestId }).catch(() => {});
};
const cancel = (requestId: string): void => {
  invoke('grpc_cancel', { requestId }).catch(() => {});
};
const closeAll = (): void => {
  activeCalls.clear();
  invoke('grpc_close_all').catch(() => {});
};

export const grpcBridge = {
  start,
  sendMessage,
  commit,
  cancel,
  closeAll,
  loadMethods,
  loadMethodsFromReflection,
};
