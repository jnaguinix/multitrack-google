use futures_util::{SinkExt, StreamExt};
use omnitracks_desktop::{
    lan::Server,
    protocol::{Clock, Outcome, Receipt, Role, Snapshot, Song, Track},
};
use serde_json::{json, Value};
use std::{net::SocketAddr, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time,
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, http, Error, Message},
    MaybeTlsStream, WebSocketStream,
};

type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn snapshot(revision: u32) -> Snapshot {
    Snapshot {
        revision,
        accepting_commands: true,
        current_song: Some(Song {
            id: format!("song-{revision}"),
            title: "Ensayo".into(),
            key: "C".into(),
            bpm: 120.0,
            beats_per_bar: 4,
            beat_unit: 4,
        }),
        tracks: vec![Track {
            id: "bass".into(),
            name: "Bajo".into(),
            color: "#ed655c".into(),
            gain: 1.0,
            muted: false,
            pan: 0.0,
            soloed: false,
            monitor: false,
            monitor_only: false,
            can_monitor: true,
        }],
        ..Snapshot::default()
    }
}

async fn start() -> Server {
    Server::bind("127.0.0.1:0".parse().unwrap()).await.unwrap()
}

fn pairing(server: &Server, role: Role) -> (SocketAddr, String) {
    let url = server.hub.pairing_url(role);
    assert!(!url.contains('#'), "las URLs remotas deben ser fijas sin #token: {url}");
    let addr = url
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    let pin = if role == Role::Mixer {
        server.hub.mixer_pin()
    } else {
        String::new()
    };
    (addr, pin)
}

async fn post_pair(addr: SocketAddr, role: Role, pin: &str) -> String {
    let mut socket = TcpStream::connect(addr).await.unwrap();
    let data = if pin.is_empty() {
        json!({}).to_string()
    } else {
        json!({ "pin": pin }).to_string()
    };
    let request = format!(
        "POST /session/{} HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://{addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",
        role.path(), data.len()
    );
    socket.write_all(request.as_bytes()).await.unwrap();
    let mut response = String::new();
    time::timeout(Duration::from_secs(2), socket.read_to_string(&mut response))
        .await
        .unwrap()
        .unwrap();
    response
}

async fn session(server: &Server, role: Role) -> (SocketAddr, String) {
    let (addr, token) = pairing(server, role);
    let response = post_pair(addr, role, &token).await;
    assert!(response.starts_with("HTTP/1.1 204"), "{response}");
    let cookie = response
        .lines()
        .find_map(|line| line.strip_prefix("set-cookie: "))
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    (addr, cookie.into())
}

async fn websocket(
    addr: SocketAddr,
    role: Role,
    cookie: &str,
    origin: &str,
) -> Result<Client, Error> {
    let mut request = format!("ws://{addr}/ws/{}", role.path())
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert(http::header::ORIGIN, origin.parse().unwrap());
    request
        .headers_mut()
        .insert(http::header::COOKIE, cookie.parse().unwrap());
    connect_async(request).await.map(|(socket, _)| socket)
}

async fn message(client: &mut Client) -> Message {
    time::timeout(Duration::from_secs(2), client.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}

async fn state(client: &mut Client) -> Value {
    serde_json::from_str(message(client).await.to_text().unwrap()).unwrap()
}

async fn send(client: &mut Client, data: Value) {
    client
        .send(Message::Text(data.to_string().into()))
        .await
        .unwrap();
}

fn status(error: Error) -> http::StatusCode {
    match error {
        Error::Http(response) => response.status(),
        other => panic!("unexpected handshake error: {other}"),
    }
}

#[tokio::test]
async fn reclaims_disconnected_sessions_without_evicting_connected_devices() {
    let server = start().await;
    let role = Role::Monitor;
    let (addr, token) = pairing(&server, role);
    let origin = format!("http://{addr}");
    let mut active = Vec::new();
    for _ in 0..16 {
        let (_, cookie) = session(&server, role).await;
        let mut client = websocket(addr, role, &cookie, &origin).await.unwrap();
        assert_eq!(state(&mut client).await["type"], "snapshot");
        active.push((cookie, client));
    }
    assert!(post_pair(addr, role, &token)
        .await
        .starts_with("HTTP/1.1 503"));

    let (old_cookie, mut disconnected) = active.pop().unwrap();
    disconnected.close(None).await.unwrap();
    time::timeout(Duration::from_secs(2), async {
        while server.hub.devices().len() == 16 {
            time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();

    let (_, new_cookie) = session(&server, role).await;
    let rejected = websocket(addr, role, &old_cookie, &origin)
        .await
        .unwrap_err();
    assert_eq!(status(rejected), http::StatusCode::UNAUTHORIZED);
    let mut replacement = websocket(addr, role, &new_cookie, &origin).await.unwrap();
    assert_eq!(state(&mut replacement).await["type"], "snapshot");
    assert_eq!(server.hub.devices().len(), 16);
    assert!(post_pair(addr, role, &token)
        .await
        .starts_with("HTTP/1.1 503"));
    server.stop().await;
}

#[tokio::test]
async fn snapshots_deltas_reconnection_and_slow_reader() {
    let server = start().await;
    let mut initial = snapshot(1);
    initial.levels = vec![37];
    server.hub.exchange(initial.clone(), vec![]);
    let (addr, cookie) = session(&server, Role::Monitor).await;
    let origin = format!("http://{addr}");
    let mut slow = websocket(addr, Role::Monitor, &cookie, &origin)
        .await
        .unwrap();
    let full = state(&mut slow).await;
    assert_eq!(full["type"], "snapshot");
    assert_eq!(full["state"]["currentSong"]["title"], "Ensayo");
    assert!(full["state"].get("tracks").is_none());
    assert!(full["state"].get("levels").is_none());

    let (_, mixer_cookie) = session(&server, Role::Mixer).await;
    let mut mixer = websocket(addr, Role::Mixer, &mixer_cookie, &origin)
        .await
        .unwrap();
    let full = state(&mut mixer).await;
    assert_eq!(full["state"]["tracks"][0]["gain"], 1.0);
    assert_eq!(full["state"]["levels"], json!([37]));
    let mut meter_update = initial.clone();
    meter_update.levels = vec![62];
    server.hub.exchange(meter_update, vec![]);
    assert_eq!(state(&mut mixer).await["state"], json!({ "levels": [62] }));
    initial.levels = vec![62];
    for tick in 1..=300 {
        let mut current = initial.clone();
        current.clock = Clock {
            position_sec: tick as f64,
            duration_sec: 300.0,
            playing: true,
            rate: 1.0,
            sampled_at_ms: tick,
        };
        server.hub.exchange(current, vec![]);
    }
    loop {
        let delta = state(&mut mixer).await;
        assert_eq!(delta["type"], "delta");
        assert_eq!(delta["state"].as_object().unwrap().len(), 1);
        if delta["state"]["clock"]["positionSec"] == 300.0 {
            break;
        }
    }

    drop(slow);
    let mut reconnect = websocket(addr, Role::Monitor, &cookie, &origin)
        .await
        .unwrap();
    let full = state(&mut reconnect).await;
    assert_eq!(full["type"], "snapshot");
    assert_eq!(full["state"]["clock"]["positionSec"], 300.0);
    server.stop().await;
    assert!(TcpStream::connect(addr).await.is_err());
}

#[tokio::test]
async fn validates_roles_origin_and_schema() {
    let server = start().await;
    let initial = snapshot(1);
    server.hub.exchange(initial.clone(), vec![]);
    let (addr, monitor_token) = pairing(&server, Role::Monitor);
    assert!(post_pair(addr, Role::Mixer, &monitor_token)
        .await
        .starts_with("HTTP/1.1 403"));

    let (_, monitor_cookie) = session(&server, Role::Monitor).await;
    let (_, mixer_cookie) = session(&server, Role::Mixer).await;
    let origin = format!("http://{addr}");
    assert_eq!(
        status(
            websocket(addr, Role::Mixer, &monitor_cookie, &origin)
                .await
                .unwrap_err()
        ),
        401
    );
    assert_eq!(
        status(
            websocket(addr, Role::Mixer, &mixer_cookie, "http://otra-web")
                .await
                .unwrap_err()
        ),
        403
    );

    let mut monitor = websocket(addr, Role::Monitor, &monitor_cookie, &origin)
        .await
        .unwrap();
    state(&mut monitor).await;
    for command in [
        json!({ "type": "setTrackGain", "revision": 1, "trackIndex": 0, "gain": 0.5 }),
        json!({ "type": "setTrackPan", "revision": 1, "trackIndex": 0, "pan": -0.5 }),
        json!({ "type": "setTrackSolo", "revision": 1, "trackIndex": 0, "soloed": true }),
    ] {
        send(&mut monitor, command).await;
    }
    assert!(matches!(message(&mut monitor).await, Message::Close(_)));

    let invalid_groups = [
        [
            json!({"type": "stop"}),
            json!({"type": "changeSong"}),
            json!({"type": "setConfig"}),
        ],
        [
            json!({ "type": "setTrackGain", "revision": 1, "trackIndex": 0, "gain": 3.5 }),
            json!({ "type": "setTrackMute", "revision": 1, "trackIndex": 8, "muted": true }),
            json!({ "type": "setTrackMute", "revision": 1, "trackIndex": 0, "muted": 1 }),
        ],
        [
            json!({ "type": "setTrackPan", "revision": 1, "trackIndex": 0, "pan": -1.1 }),
            json!({ "type": "setTrackPan", "revision": 1, "trackIndex": 0, "pan": 1.1 }),
            json!({ "type": "setTrackSolo", "revision": 1, "trackIndex": 0, "soloed": 1 }),
        ],
    ];
    for group in invalid_groups {
        let mut mixer = websocket(addr, Role::Mixer, &mixer_cookie, &origin)
            .await
            .unwrap();
        state(&mut mixer).await;
        for command in group {
            send(&mut mixer, command).await;
        }
        assert!(matches!(message(&mut mixer).await, Message::Close(_)));
    }
    assert!(server.hub.exchange(initial, vec![]).is_empty());
    server.stop().await;
}

#[tokio::test]
async fn dispatches_only_current_tracks_and_revokes_a_device() {
    let server = start().await;
    let initial = snapshot(1);
    server.hub.exchange(initial.clone(), vec![]);
    let (addr, cookie) = session(&server, Role::Mixer).await;
    let origin = format!("http://{addr}");
    let mut mixer = websocket(addr, Role::Mixer, &cookie, &origin)
        .await
        .unwrap();
    let full = state(&mut mixer).await;
    assert_eq!(full["state"]["tracks"][0]["color"], "#ed655c");
    assert_eq!(full["state"]["tracks"][0]["pan"], 0.0);
    assert_eq!(full["state"]["tracks"][0]["soloed"], false);
    let requests = [
        json!({ "type": "setTrackGain", "revision": 1, "trackIndex": 0, "gain": 3.1623 }),
        json!({ "type": "setTrackPan", "revision": 1, "trackIndex": 0, "pan": -0.65 }),
        json!({ "type": "setTrackSolo", "revision": 1, "trackIndex": 0, "soloed": true }),
    ];
    for request in &requests {
        send(&mut mixer, request.clone()).await;
    }

    let commands = time::timeout(Duration::from_secs(2), async {
        let mut commands = Vec::new();
        while commands.len() < requests.len() {
            commands.extend(server.hub.exchange(initial.clone(), vec![]));
            if commands.len() < requests.len() {
                time::sleep(Duration::from_millis(10)).await;
            }
        }
        commands
    })
    .await
    .unwrap();
    for (command, request) in commands.iter().zip(requests) {
        assert_eq!(command.track_id, "bass");
        assert_eq!(serde_json::to_value(&command.command).unwrap(), request);
    }
    let mut changed = initial.clone();
    changed.tracks[0].gain = 3.1623;
    changed.tracks[0].pan = -0.65;
    changed.tracks[0].soloed = true;
    server.hub.exchange(
        changed,
        commands
            .into_iter()
            .map(|command| Receipt {
                id: command.id,
                outcome: Outcome::Applied,
            })
            .collect(),
    );
    let delta = state(&mut mixer).await;
    assert_eq!(delta["state"]["tracks"][0]["gain"], 3.1623);
    assert_eq!(delta["state"]["tracks"][0]["pan"], -0.65);
    assert_eq!(delta["state"]["tracks"][0]["soloed"], true);

    send(
        &mut mixer,
        json!({ "type": "setTrackMute", "revision": 1, "trackIndex": 0, "muted": true }),
    )
    .await;
    assert!(server.hub.exchange(snapshot(2), vec![]).is_empty());
    assert_eq!(state(&mut mixer).await["state"]["revision"], 2);
    let device = server.hub.devices().pop().unwrap();
    assert!(server.hub.kick(device.id));
    // On Windows, a simultaneous client write can reset TCP before the close frame arrives.
    // In both cases the device must disconnect and the old cookie must fail authentication.
    match time::timeout(Duration::from_secs(2), mixer.next())
        .await
        .unwrap()
    {
        Some(Ok(Message::Close(Some(frame)))) => assert_eq!(u16::from(frame.code), 4403),
        Some(Err(Error::Io(error))) if error.kind() == std::io::ErrorKind::ConnectionReset => {}
        None => {}
        other => panic!("expected revocation disconnect, got {other:?}"),
    }
    assert_eq!(
        status(
            websocket(addr, Role::Mixer, &cookie, &origin)
                .await
                .unwrap_err()
        ),
        401
    );
    assert!(server.hub.exchange(snapshot(2), vec![]).is_empty());
    server.stop().await;
}

#[tokio::test]
async fn kicking_a_mixer_rotates_pin_and_monitor_stays_open() {
    let server = start().await;
    server.hub.exchange(snapshot(1), vec![]);
    let (addr, old_cookie) = session(&server, Role::Mixer).await;
    let (_, old_pin) = pairing(&server, Role::Mixer);
    let device = server.hub.devices();
    assert!(device.is_empty(), "sin socket abierto no hay dispositivo conectado");
    let origin = format!("http://{addr}");
    let _mixer = websocket(addr, Role::Mixer, &old_cookie, &origin).await.unwrap();
    let device = loop {
        if let Some(device) = server.hub.devices().pop() {
            break device;
        }
        time::sleep(Duration::from_millis(10)).await;
    };
    assert!(server.hub.kick(device.id));

    // El PIN viejo ya no sirve: quien fue expulsado no puede volver con él.
    assert!(post_pair(addr, Role::Mixer, &old_pin)
        .await
        .starts_with("HTTP/1.1 403"));
    let (_, new_pin) = pairing(&server, Role::Mixer);
    assert_ne!(new_pin, old_pin, "al expulsar un sonidista el PIN rota");
    assert!(post_pair(addr, Role::Mixer, &new_pin)
        .await
        .starts_with("HTTP/1.1 204"));
    // Músicos sigue entrando directo sin PIN.
    assert!(post_pair(addr, Role::Monitor, "")
        .await
        .starts_with("HTTP/1.1 204"));
    server.stop().await;
}

#[tokio::test]
async fn pairing_failures_from_one_origin_are_limited() {
    let server = start().await;
    let (addr, pin) = pairing(&server, Role::Mixer);
    for _ in 0..5 {
        assert!(post_pair(addr, Role::Mixer, "0000")
            .await
            .starts_with("HTTP/1.1 403"));
    }
    // Tras 5 fallos seguidos este origen queda bloqueado un rato, incluso con el PIN bueno.
    assert!(post_pair(addr, Role::Mixer, "0000")
        .await
        .starts_with("HTTP/1.1 429"));
    assert!(post_pair(addr, Role::Mixer, &pin)
        .await
        .starts_with("HTTP/1.1 429"));
    server.stop().await;
}

#[tokio::test]
async fn non_ascii_text_goes_through_snapshots_and_bad_commands_do_not_break_the_socket() {
    let server = start().await;
    let mut initial = snapshot(1);
    let titulo = "Canción — Él, ñandú, 日本語 🎵";
    initial.current_song.as_mut().unwrap().title = titulo.into();
    initial.tracks[0].name = "Guía de Señor".into();
    server.hub.exchange(initial.clone(), vec![]);
    let (addr, cookie) = session(&server, Role::Mixer).await;
    let origin = format!("http://{addr}");
    let mut mixer = websocket(addr, Role::Mixer, &cookie, &origin).await.unwrap();
    let full = state(&mut mixer).await;
    assert_eq!(full["state"]["currentSong"]["title"], titulo);
    assert_eq!(full["state"]["tracks"][0]["name"], "Guía de Señor");

    // Un comando con texto no ASCII (tipo desconocido, valores raros) se rechaza sin tumbar el servidor ni el socket.
    send(&mut mixer, json!({ "type": "cambiarCanción", "título": "Él 🎵", "revision": 1 })).await;
    send(
        &mut mixer,
        json!({ "type": "setTrackMute", "revision": 1, "trackIndex": 0, "muted": true }),
    )
    .await;
    let mut seen = Vec::new();
    time::timeout(Duration::from_secs(2), async {
        loop {
            let commands = server.hub.exchange(initial.clone(), vec![]);
            seen.extend(commands);
            if !seen.is_empty() {
                break;
            }
            time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(seen.len(), 1, "el comando válido llega aunque antes hubo uno inválido con texto no ASCII");
    server.stop().await;
}

#[tokio::test]
async fn session_cookie_persists_across_mobile_suspend_and_allows_repair_until_kicked() {
    let server = start().await;
    let (addr, token) = pairing(&server, Role::Mixer);
    let response = post_pair(addr, Role::Mixer, &token).await;
    assert!(response.starts_with("HTTP/1.1 204"), "{response}");
    let set_cookie = response
        .lines()
        .find_map(|line| line.strip_prefix("set-cookie: "))
        .expect("debe emitir Set-Cookie");
    assert!(set_cookie.contains("HttpOnly"), "la cookie debe seguir siendo HttpOnly: {set_cookie}");
    assert!(
        set_cookie.contains("Max-Age="),
        "la cookie necesita Max-Age para que el navegador móvil no la descarte al suspender: {set_cookie}"
    );
    assert!(
        set_cookie.contains("SameSite=Lax"),
        "la cookie usa SameSite=Lax para sobrevivir al volver desde apps externas o suspensión: {set_cookie}"
    );

    // Si un WebView móvil aún descartara la cookie al suspender, re-emparejar con el enlace vigente recupera sesión.
    let repair = post_pair(addr, Role::Mixer, &token).await;
    assert!(repair.starts_with("HTTP/1.1 204"), "re-emparejar sin cookie debe recuperar la sesión: {repair}");
    let repaired_cookie = repair
        .lines()
        .find_map(|line| line.strip_prefix("set-cookie: "))
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let origin = format!("http://{addr}");
    let mut mixer = websocket(addr, Role::Mixer, &repaired_cookie, &origin).await.unwrap();
    assert_eq!(state(&mut mixer).await["type"], "snapshot");

    // Pero si el portátil expulsa al dispositivo, el enlace viejo ya no puede recuperar la sesión.
    let device = server.hub.devices().pop().unwrap();
    assert!(server.hub.kick(device.id));
    assert!(
        post_pair(addr, Role::Mixer, &token)
            .await
            .starts_with("HTTP/1.1 403"),
        "tras expulsar, el enlace viejo no debe poder re-emparejar"
    );
    server.stop().await;
}

#[tokio::test]
async fn mixer_supports_monitor_monitor_only_and_master_gains_and_blocks_click_monitor() {
    let server = start().await;
    let mut initial = snapshot(1);
    initial.tracks.push(Track {
        id: "click".into(),
        name: "Click".into(),
        color: "#0891B2".into(),
        gain: 1.0,
        muted: false,
        pan: 0.0,
        soloed: false,
        monitor: false,
        monitor_only: false,
        can_monitor: false,
    });
    server.hub.exchange(initial.clone(), vec![]);
    let (addr, cookie) = session(&server, Role::Mixer).await;
    let origin = format!("http://{addr}");
    let mut mixer = websocket(addr, Role::Mixer, &cookie, &origin).await.unwrap();
    let full = state(&mut mixer).await;
    assert_eq!(full["state"]["masterGain"], 1.0);
    assert_eq!(full["state"]["monitorGain"], 1.0);
    assert_eq!(full["state"]["tracks"][0]["canMonitor"], true);
    assert_eq!(full["state"]["tracks"][1]["canMonitor"], false);

    // Aur., Int., Main y Monitor válidos en instrumento y maestros.
    let valid = [
        json!({ "type": "setTrackMonitor", "revision": 1, "trackIndex": 0, "monitor": true }),
        json!({ "type": "setTrackMonitorOnly", "revision": 1, "trackIndex": 0, "monitorOnly": true }),
        json!({ "type": "setMasterGain", "revision": 1, "gain": 0.8 }),
        json!({ "type": "setMonitorGain", "revision": 1, "gain": 0.65 }),
    ];
    for req in &valid {
        send(&mut mixer, req.clone()).await;
    }
    let commands = time::timeout(Duration::from_secs(2), async {
        let mut out = Vec::new();
        while out.len() < valid.len() {
            out.extend(server.hub.exchange(initial.clone(), vec![]));
            if out.len() < valid.len() {
                time::sleep(Duration::from_millis(10)).await;
            }
        }
        out
    })
    .await
    .unwrap();
    assert_eq!(commands[0].track_id, "bass");
    assert_eq!(commands[1].track_id, "bass");
    assert_eq!(commands[2].track_id, "__master__");
    assert_eq!(commands[3].track_id, "__monitor__");

    // Intentar activar Aur. o Int. en Click (canMonitor=false) se rechaza y no entra en cola.
    for _ in 0..3 {
        send(
            &mut mixer,
            json!({ "type": "setTrackMonitorOnly", "revision": 1, "trackIndex": 1, "monitorOnly": true }),
        )
        .await;
    }
    assert!(matches!(message(&mut mixer).await, Message::Close(_)));
    server.stop().await;
}
