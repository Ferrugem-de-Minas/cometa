//! Authentication helpers that need the native side:
//! - OAuth 2 / login windows (upstream: main/authorizeUserInWindow.ts)
//! - NTLM v2 message construction (upstream relied on libcurl)
//! - Postman data dump extraction (upstream: main/ipc/extractPostmanDataDump.ts)

use std::sync::{Arc, Mutex};

use serde_json::Value;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// Opens a window at `url` and resolves with the first URL that matches
/// `success_regex` (or fails when `failure_regex` matches / window closes).
#[tauri::command]
pub async fn authorize_in_window(
    app: tauri::AppHandle,
    url: String,
    success_regex: String,
    failure_regex: String,
) -> Result<String, String> {
    let ok_re = regex::Regex::new(&success_regex).map_err(|e| e.to_string())?;
    let fail_re = regex::Regex::new(&failure_regex).map_err(|e| e.to_string())?;
    let parsed: url::Url = url.parse().map_err(|e| format!("Invalid authorization URL: {e}"))?;

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    let label = format!("oauth-{}", uuid::Uuid::new_v4().simple());

    let tx_nav = tx.clone();
    let app_nav = app.clone();
    let label_nav = label.clone();
    let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(parsed))
        .title(crate::i18n::tr("Autorização", "Authorization"))
        .inner_size(600.0, 760.0)
        .on_navigation(move |u| {
            let s = u.to_string();
            let result = if ok_re.is_match(&s) {
                Some(Ok(s))
            } else if fail_re.is_match(&s) {
                Some(Err(format!("Authorization failed: {s}")))
            } else {
                None
            };
            if let Some(r) = result {
                if let Some(tx) = tx_nav.lock().unwrap().take() {
                    let _ = tx.send(r);
                }
                let app2 = app_nav.clone();
                let label2 = label_nav.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    if let Some(w) = app2.get_webview_window(&label2) {
                        let _ = w.close();
                    }
                });
                return false;
            }
            true
        })
        .build()
        .map_err(|e| e.to_string())?;

    let tx_close = tx.clone();
    window.on_window_event(move |ev| {
        if let tauri::WindowEvent::Destroyed = ev {
            if let Some(tx) = tx_close.lock().unwrap().take() {
                let _ = tx.send(Err("Authorization window closed".into()));
            }
        }
    });

    rx.await.map_err(|_| "Authorization cancelled".to_string())?
}

/// Extracts the archive and returns the parsed JSON files inside it
/// (`{ collectionList, envList }`), like upstream's Postman data dump import.
#[tauri::command]
pub async fn extract_postman_data_dump(archive_path: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = std::fs::File::open(&archive_path).map_err(|e| e.to_string())?;
        let mut zip = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
        let mut collections = vec![];
        let mut envs = vec![];
        for i in 0..zip.len() {
            let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
            let name = entry.name().to_string();
            if !name.ends_with(".json") {
                continue;
            }
            let mut s = String::new();
            use std::io::Read;
            if entry.read_to_string(&mut s).is_err() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(&s) else { continue };
            if name.contains("environment") {
                envs.push(v);
            } else if name.contains("collection") {
                collections.push(v);
            }
        }
        Ok(serde_json::json!({ "collectionList": collections, "envList": envs }))
    })
    .await
    .map_err(|e| e.to_string())?
}

pub mod ntlm {
    //! Minimal NTLMv2 client (MS-NLMP) for HTTP authentication.
    use base64::Engine;
    use hmac::{Hmac, Mac};
    use md4::{Digest, Md4};
    use md5::Md5;

    type HmacMd5 = Hmac<Md5>;

    const FLAGS: u32 = 0x0000_0001 // NEGOTIATE_UNICODE
        | 0x0000_0002 // NEGOTIATE_OEM
        | 0x0000_0004 // REQUEST_TARGET
        | 0x0000_0200 // NEGOTIATE_NTLM
        | 0x0000_8000 // ALWAYS_SIGN
        | 0x0008_0000 // EXTENDED_SESSIONSECURITY
        | 0x0080_0000 // TARGET_INFO
        | 0x2000_0000 // 128
        | 0x8000_0000; // 56

    fn b64() -> base64::engine::GeneralPurpose {
        base64::engine::general_purpose::STANDARD
    }

    fn utf16(s: &str) -> Vec<u8> {
        s.encode_utf16().flat_map(|c| c.to_le_bytes()).collect()
    }

    fn hmac_md5(key: &[u8], data: &[u8]) -> Vec<u8> {
        let mut m = HmacMd5::new_from_slice(key).expect("hmac key");
        m.update(data);
        m.finalize().into_bytes().to_vec()
    }

    pub fn negotiate_message_b64() -> String {
        let mut m = Vec::with_capacity(32);
        m.extend(b"NTLMSSP\0");
        m.extend(1u32.to_le_bytes());
        m.extend(FLAGS.to_le_bytes());
        m.extend([0u8; 8]); // domain
        m.extend([0u8; 8]); // workstation
        b64().encode(m)
    }

    fn read_buf(msg: &[u8], at: usize) -> Option<Vec<u8>> {
        let len = u16::from_le_bytes([*msg.get(at)?, *msg.get(at + 1)?]) as usize;
        let off = u32::from_le_bytes([*msg.get(at + 4)?, *msg.get(at + 5)?, *msg.get(at + 6)?, *msg.get(at + 7)?]) as usize;
        msg.get(off..off + len).map(|s| s.to_vec())
    }

    pub fn authenticate_message_b64(
        challenge_b64: &str,
        user: &str,
        password: &str,
        domain: &str,
        workstation: &str,
    ) -> Result<String, String> {
        let msg = b64().decode(challenge_b64.trim()).map_err(|e| e.to_string())?;
        if msg.len() < 32 || &msg[0..8] != b"NTLMSSP\0" || msg[8] != 2 {
            return Err("invalid NTLM challenge".into());
        }
        let server_challenge = &msg[24..32];
        let target_info = read_buf(&msg, 40).unwrap_or_default();

        // DOMAIN\user syntax
        let (mut dom, usr) = match user.split_once('\\') {
            Some((d, u)) => (d.to_string(), u.to_string()),
            None => (domain.to_string(), user.to_string()),
        };
        if dom.is_empty() {
            dom = String::from_utf16_lossy(
                &read_buf(&msg, 12).unwrap_or_default().chunks(2).map(|c| u16::from_le_bytes([c[0], *c.get(1).unwrap_or(&0)])).collect::<Vec<_>>(),
            );
        }

        let nt_hash = Md4::digest(utf16(password)).to_vec();
        let ntowf = hmac_md5(&nt_hash, &utf16(&(usr.to_uppercase() + &dom)));

        let client_challenge: [u8; 8] = rand::random();
        let ts = ((std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 11_644_473_600) * 10_000_000).to_le_bytes();

        let mut temp = vec![1u8, 1, 0, 0, 0, 0, 0, 0];
        temp.extend(ts);
        temp.extend(client_challenge);
        temp.extend([0u8; 4]);
        temp.extend(&target_info);
        temp.extend([0u8; 4]);

        let mut sc_temp = server_challenge.to_vec();
        sc_temp.extend(&temp);
        let nt_proof = hmac_md5(&ntowf, &sc_temp);
        let mut nt_response = nt_proof.clone();
        nt_response.extend(&temp);

        let mut sc_cc = server_challenge.to_vec();
        sc_cc.extend(client_challenge);
        let mut lm_response = hmac_md5(&ntowf, &sc_cc);
        lm_response.extend(client_challenge);

        let dom_b = utf16(&dom);
        let usr_b = utf16(&usr);
        let ws_b = utf16(workstation);

        let header_len = 64u32;
        let mut payload: Vec<u8> = vec![];
        let mut fields = vec![];
        for part in [&lm_response, &nt_response, &dom_b, &usr_b, &ws_b] {
            fields.push((part.len() as u16, header_len + payload.len() as u32));
            payload.extend(part.iter());
        }
        let session_key_off = header_len + payload.len() as u32;

        let mut out = vec![];
        out.extend(b"NTLMSSP\0");
        out.extend(3u32.to_le_bytes());
        for (len, off) in &fields {
            out.extend(len.to_le_bytes());
            out.extend(len.to_le_bytes());
            out.extend(off.to_le_bytes());
        }
        // session key (empty)
        out.extend(0u16.to_le_bytes());
        out.extend(0u16.to_le_bytes());
        out.extend(session_key_off.to_le_bytes());
        out.extend(FLAGS.to_le_bytes());
        out.extend(payload);
        Ok(b64().encode(out))
    }
}
