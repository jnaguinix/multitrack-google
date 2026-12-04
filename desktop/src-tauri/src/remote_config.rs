use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// Configuración persistente de «Conexión remota» (`remote_settings.json` en `app_local_data_dir`).
/// Permite conservar el PIN de Sonidista, el auto-inicio y la última interfaz elegida entre servicios.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConfig {
    pub mixer_pin: String,
    #[serde(default)]
    pub auto_start: bool,
    #[serde(default)]
    pub preferred_address: Option<String>,
}

/// Genera un PIN numérico aleatorio de 4 dígitos (`1000..=9999`) con `getrandom`.
pub fn generate_pin() -> io::Result<String> {
    let mut bytes = [0u8; 4];
    getrandom::fill(&mut bytes).map_err(|error| io::Error::other(error.to_string()))?;
    let raw = u32::from_le_bytes(bytes);
    let pin = 1000 + (raw % 9000);
    Ok(format!("{pin:04}"))
}

/// Valida un PIN de Sonidista: entre 4 y 8 dígitos numéricos.
pub fn validate_pin(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() < 4 || trimmed.len() > 8 || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err("El PIN debe tener entre 4 y 8 números (por ejemplo, 4829).".into());
    }
    Ok(trimmed.to_string())
}

pub struct RemoteConfigStore {
    path: PathBuf,
    config: RemoteConfig,
}

impl RemoteConfigStore {
    pub fn load_or_create(path: PathBuf) -> Self {
        let mut loaded = read_config(&path);
        let needs_save = loaded.is_none();
        let config = loaded.take().unwrap_or_else(|| RemoteConfig {
            mixer_pin: generate_pin().unwrap_or_else(|_| "4829".to_string()),
            auto_start: false,
            preferred_address: None,
        });
        let store = Self { path, config };
        if needs_save {
            if let Err(error) = write_config(&store.path, &store.config) {
                tracing::warn!(%error, "No se pudo guardar remote_settings.json inicial");
            }
        }
        store
    }

    pub fn get(&self) -> RemoteConfig {
        self.config.clone()
    }

    pub fn update(
        &mut self,
        mixer_pin: Option<String>,
        auto_start: Option<bool>,
        preferred_address: Option<Option<String>>,
    ) -> Result<RemoteConfig, String> {
        let mut next = self.config.clone();
        if let Some(pin) = mixer_pin {
            next.mixer_pin = validate_pin(&pin)?;
        }
        if let Some(auto) = auto_start {
            next.auto_start = auto;
        }
        if let Some(addr) = preferred_address {
            next.preferred_address = addr.and_then(|s| {
                let t = s.trim().to_string();
                (!t.is_empty()).then_some(t)
            });
        }
        write_config(&self.path, &next)
            .map_err(|error| format!("No se pudo guardar la configuración remota: {error}"))?;
        self.config = next.clone();
        Ok(next)
    }

    pub fn set_pin_direct(&mut self, pin: String) -> Result<RemoteConfig, String> {
        self.update(Some(pin), None, None)
    }

    pub fn regenerate_pin(&mut self) -> Result<RemoteConfig, String> {
        // Evitar repetir el mismo PIN al regenerar.
        let mut candidate = generate_pin()
            .map_err(|error| format!("No se pudo generar un nuevo PIN: {error}"))?;
        if candidate == self.config.mixer_pin {
            candidate = generate_pin()
                .map_err(|error| format!("No se pudo generar un nuevo PIN: {error}"))?;
        }
        self.update(Some(candidate), None, None)
    }
}

fn read_config(path: &Path) -> Option<RemoteConfig> {
    let text = fs::read_to_string(path).ok()?;
    let mut cfg: RemoteConfig = serde_json::from_str(&text).ok()?;
    cfg.mixer_pin = validate_pin(&cfg.mixer_pin).ok()?;
    Some(cfg)
}

fn write_config(path: &Path, config: &RemoteConfig) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(config)
        .map_err(|error| io::Error::other(error.to_string()))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json.as_bytes())?;
    if let Err(err) = fs::rename(&tmp, path) {
        // En Windows, rename sobre archivo existente puede fallar: quitamos el viejo y reintentamos.
        let _ = fs::remove_file(path);
        fs::rename(&tmp, path).map_err(|_| err)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valida_pin_numerico_y_rechaza_invalidos() {
        assert_eq!(validate_pin(" 4829 "), Ok("4829".into()));
        assert_eq!(validate_pin("12345678"), Ok("12345678".into()));
        assert!(validate_pin("123").is_err(), "menos de 4 dígitos");
        assert!(validate_pin("123456789").is_err(), "más de 8 dígitos");
        assert!(validate_pin("12a4").is_err(), "no numérico");
        assert!(validate_pin("").is_err(), "vacío");
    }

    #[test]
    fn persiste_y_recupera_configuracion_y_regenera_pin() {
        let dir = std::env::temp_dir().join(format!(
            "omnitracks_remote_cfg_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("remote_settings.json");

        let mut store = RemoteConfigStore::load_or_create(path.clone());
        let initial = store.get();
        assert_eq!(initial.mixer_pin.len(), 4);
        assert!(!initial.auto_start);

        let updated = store
            .update(Some("9012".into()), Some(true), Some(Some("192.168.1.50".into())))
            .unwrap();
        assert_eq!(updated.mixer_pin, "9012");
        assert!(updated.auto_start);
        assert_eq!(updated.preferred_address.as_deref(), Some("192.168.1.50"));

        let reloaded = RemoteConfigStore::load_or_create(path);
        assert_eq!(reloaded.get(), updated);

        let regen = store.regenerate_pin().unwrap();
        assert_eq!(regen.mixer_pin.len(), 4);
        assert_ne!(regen.mixer_pin, "9012");

        let _ = fs::remove_dir_all(dir);
    }
}
