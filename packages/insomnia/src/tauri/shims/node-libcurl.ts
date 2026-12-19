// The real HTTP engine is implemented in Rust (src-tauri). Only enum values
// referenced by shared code are kept here.
export const CurlHttpVersion = { None: 0, V1_0: 1, V1_1: 2, V2_0: 3, V2Tls: 4, V2PriorKnowledge: 5, v3: 30 };
export const CurlNetrc = { Ignored: 0, Optional: 1, Required: 2 };
export const CurlAuth = { Basic: 1, Digest: 2, Ntlm: 8, Any: -17 };
export const CurlInfoDebug = { Text: 0, HeaderIn: 1, HeaderOut: 2, DataIn: 3, DataOut: 4, SslDataIn: 5, SslDataOut: 6 };
export const CurlFeature = {};
export const CurlCode = {};
export const CurlSslOpt = {};
export class Curl {}
export default { CurlHttpVersion, CurlNetrc, CurlAuth, CurlInfoDebug, Curl };
