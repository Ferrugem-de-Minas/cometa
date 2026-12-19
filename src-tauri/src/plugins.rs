//! Plugin installation from the npm registry.
//!
//! Upstream Insomnia runs a bundled Yarn to install plugins. Cometa talks to the registry itself:
//! it reads the package metadata, checks that it is an Insomnia plugin (the `insomnia` attribute
//! in package.json), downloads the tarball and installs its dependencies, flattened, into the
//! plugin's own node_modules folder.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde_json::Value;

const REGISTRY: &str = "https://registry.npmjs.org";
const MAX_PACKAGES: usize = 400;

fn split_lookup(lookup: &str) -> (String, Option<String>) {
    let lookup = lookup.trim();
    // Scoped names start with '@', so only an '@' after the first character starts a version.
    if let Some(idx) = lookup[1.min(lookup.len())..].find('@').map(|i| i + 1) {
        let (name, version) = lookup.split_at(idx);
        return (name.to_string(), Some(version[1..].to_string()));
    }
    (lookup.to_string(), None)
}

fn registry_url(name: &str) -> String {
    // Scoped packages keep '@' but encode the slash.
    format!("{REGISTRY}/{}", name.replace('/', "%2F"))
}

async fn fetch_metadata(client: &reqwest::Client, name: &str) -> Result<Value, String> {
    let resp = client
        .get(registry_url(name))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("Failed to reach the npm registry for {name}: {e}"))?;
    if resp.status().as_u16() == 404 {
        return Err(format!("Package \"{name}\" was not found on npm"));
    }
    if !resp.status().is_success() {
        return Err(format!("npm registry returned HTTP {} for {name}", resp.status()));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

/// Picks the version to install for a range, like npm does in the common cases.
fn pick_version(meta: &Value, range: Option<&str>) -> Option<String> {
    let versions = meta.get("versions")?.as_object()?;
    let latest = meta
        .get("dist-tags")
        .and_then(|t| t.get("latest"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let range = range.map(str::trim).filter(|r| !r.is_empty() && *r != "*" && *r != "latest");
    let Some(range) = range else { return latest };
    if versions.contains_key(range) {
        return Some(range.to_string());
    }
    if let Some(tag) = meta.get("dist-tags").and_then(|t| t.get(range)).and_then(Value::as_str) {
        return Some(tag.to_string());
    }
    // Try each alternative of "a || b", newest version first.
    let mut parsed: Vec<semver::Version> = versions
        .keys()
        .filter_map(|v| semver::Version::parse(v).ok())
        .filter(|v| v.pre.is_empty())
        .collect();
    parsed.sort();
    parsed.reverse();
    let reqs: Vec<semver::VersionReq> = range
        .split("||")
        .filter_map(|alternative| {
            let alt = alternative.trim().replace(".x", ".*").replace(" - ", " >=");
            // npm allows space separated comparators ("1.2.3 <2"); semver wants commas.
            let normalized = alt.split_whitespace().collect::<Vec<_>>().join(", ");
            semver::VersionReq::parse(&normalized).ok()
        })
        .collect();
    if let Some(v) = parsed.iter().find(|v| reqs.iter().any(|r| r.matches(v))) {
        return Some(v.to_string());
    }
    latest
}

async fn download_into(client: &reqwest::Client, tarball: &str, dest: &Path) -> Result<(), String> {
    let bytes = client
        .get(tarball)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Failed to make plugin request {tarball}: {e}"))?
        .bytes()
        .await
        .map_err(|e| e.to_string())?;
    let dest = dest.to_path_buf();
    tokio::task::spawn_blocking(move || extract_tgz(&bytes, &dest))
        .await
        .map_err(|e| e.to_string())?
}

/// Extracts an npm tarball, dropping its first folder ("package/").
fn extract_tgz(bytes: &[u8], dest: &Path) -> Result<(), String> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes));
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    for entry in archive.entries().map_err(|e| e.to_string())? {
        let mut entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path().map_err(|e| e.to_string())?.into_owned();
        let mut parts = path.components();
        parts.next(); // "package"
        let rel: PathBuf = parts.as_path().to_path_buf();
        if rel.as_os_str().is_empty()
            || rel.components().any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::RootDir | std::path::Component::Prefix(_)))
        {
            continue;
        }
        let target = dest.join(&rel);
        match entry.header().entry_type() {
            tar::EntryType::Directory => {
                std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            }
            tar::EntryType::Regular | tar::EntryType::Continuous => {
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let mut data = Vec::new();
                entry.read_to_end(&mut data).map_err(|e| e.to_string())?;
                std::fs::write(&target, data).map_err(|e| e.to_string())?;
            }
            _ => {} // links and others are skipped
        }
    }
    Ok(())
}

fn version_meta<'a>(meta: &'a Value, version: &str) -> Option<&'a Value> {
    meta.get("versions")?.get(version)
}

#[tauri::command]
pub async fn install_plugin(lookup_name: String, plugins_dir: String) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .user_agent(concat!("cometa/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?;
    let (name, range) = split_lookup(&lookup_name);
    if name.is_empty() {
        return Err("Plugin name is required".into());
    }
    let meta = fetch_metadata(&client, &name).await?;
    let version = pick_version(&meta, range.as_deref()).ok_or_else(|| format!("No version of {name} matches {lookup_name}"))?;
    let info = version_meta(&meta, &version).ok_or_else(|| format!("Version {version} of {name} not found"))?;
    if info.get("insomnia").is_none() {
        return Err(format!("\"{name}\" not a plugin! Package missing \"insomnia\" attribute"));
    }
    let tarball = info
        .pointer("/dist/tarball")
        .and_then(Value::as_str)
        .ok_or("Package has no tarball")?
        .to_string();

    let plugin_dir = Path::new(&plugins_dir).join(&name);
    // Install into a temporary folder first so a failed install leaves nothing half done.
    let tmp_dir = Path::new(&plugins_dir).join(format!(".installing-{}", uuid::Uuid::new_v4()));
    let result: Result<(), String> = async {
        download_into(&client, &tarball, &tmp_dir).await?;
        let modules = tmp_dir.join("node_modules");
        let mut installed: HashSet<String> = HashSet::new();
        let mut queue: VecDeque<(String, String)> = VecDeque::new();
        let mut cache: HashMap<String, Value> = HashMap::new();
        let deps = |v: &Value| -> Vec<(String, String)> {
            v.get("dependencies")
                .and_then(Value::as_object)
                .map(|m| m.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or("*").to_string())).collect())
                .unwrap_or_default()
        };
        queue.extend(deps(info));
        while let Some((dep, dep_range)) = queue.pop_front() {
            if installed.contains(&dep) {
                continue;
            }
            if installed.len() >= MAX_PACKAGES {
                return Err(format!("{name} has too many dependencies to install"));
            }
            installed.insert(dep.clone());
            let dep_meta = match cache.get(&dep) {
                Some(m) => m.clone(),
                None => {
                    let m = fetch_metadata(&client, &dep).await?;
                    cache.insert(dep.clone(), m.clone());
                    m
                }
            };
            let Some(dep_version) = pick_version(&dep_meta, Some(&dep_range)) else { continue };
            let Some(dep_info) = version_meta(&dep_meta, &dep_version) else { continue };
            if let Some(url) = dep_info.pointer("/dist/tarball").and_then(Value::as_str) {
                download_into(&client, url, &modules.join(&dep)).await?;
            }
            queue.extend(deps(dep_info));
        }
        Ok(())
    }
    .await;

    if let Err(e) = result {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err(e);
    }
    if plugin_dir.exists() {
        std::fs::remove_dir_all(&plugin_dir).map_err(|e| e.to_string())?;
    }
    if let Some(parent) = plugin_dir.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp_dir, &plugin_dir).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lookup_names() {
        assert_eq!(split_lookup("insomnia-plugin-foo"), ("insomnia-plugin-foo".into(), None));
        assert_eq!(split_lookup("insomnia-plugin-foo@1.2.0"), ("insomnia-plugin-foo".into(), Some("1.2.0".into())));
        assert_eq!(split_lookup("@scope/plugin"), ("@scope/plugin".into(), None));
        assert_eq!(split_lookup("@scope/plugin@^2"), ("@scope/plugin".into(), Some("^2".into())));
    }

    #[test]
    fn versions() {
        let meta = serde_json::json!({
            "dist-tags": { "latest": "2.1.0" },
            "versions": { "1.0.0": {}, "1.4.2": {}, "2.0.0": {}, "2.1.0": {} }
        });
        assert_eq!(pick_version(&meta, None).as_deref(), Some("2.1.0"));
        assert_eq!(pick_version(&meta, Some("^1.0.0")).as_deref(), Some("1.4.2"));
        assert_eq!(pick_version(&meta, Some("~2.0.0")).as_deref(), Some("2.0.0"));
        assert_eq!(pick_version(&meta, Some("1.x || 2.0.x")).as_deref(), Some("2.0.0"));
        assert_eq!(pick_version(&meta, Some(">=1.0.0 <2.0.0")).as_deref(), Some("1.4.2"));
    }
}
