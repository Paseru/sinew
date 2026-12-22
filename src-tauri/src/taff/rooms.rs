//! Discussions between people. One socket stays open per discussion, so a message arrives while the user works
//! elsewhere. The format and the list of discussions are in `claakecode_taff::rooms`.

use super::pages::server;
use super::root;
use crate::*;
use std::collections::BTreeMap;
use claakecode_taff::rooms::{self, Message, MessageKind, Room};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{self, Message as Frame};

const CHANGED_EVENT: &str = "taff-rooms-changed";
const PING_EVERY: Duration = Duration::from_secs(30);
const LONGEST_WAIT: Duration = Duration::from_secs(60);
/// Sent by the server when the owner closes the discussion.
const CLOSED: u16 = 4001;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Shown {
    n: u64,
    at: u64,
    mine: bool,
    #[serde(flatten)]
    message: Message,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Line {
    Connecting,
    Online,
    Offline,
    Closed,
}

struct Live {
    line: Line,
    messages: Vec<Shown>,
    /// What this computer has to send. Dropping it ends the task of the socket.
    outbox: mpsc::UnboundedSender<String>,
}

static LIVE: StdMutex<BTreeMap<String, Live>> = StdMutex::new(BTreeMap::new());

fn with_live<T>(id: &str, edit: impl FnOnce(&mut Live) -> T) -> Option<T> {
    let mut live = LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    live.get_mut(id).map(edit)
}

fn find(id: &str) -> std::result::Result<Room, String> {
    let rooms = rooms::load(&root()?).map_err(error_to_string)?;
    rooms.into_iter().find(|room| room.id == id).ok_or_else(|| "failed".into())
}

fn unread(room: &Room, messages: &[Shown]) -> usize {
    let new = |shown: &&Shown| shown.n > room.seen && !shown.mine && shown.message.kind != MessageKind::Joined;
    messages.iter().filter(new).count()
}

/// True while a message waits to be read.
pub(super) fn any_unread() -> bool {
    let rooms = root().ok().and_then(|root| rooms::load(&root).ok()).unwrap_or_default();
    rooms.iter().any(|room| with_live(&room.id, |live| unread(room, &live.messages)).unwrap_or(0) > 0)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomView {
    id: String,
    name: String,
    my_name: String,
    link: String,
    owner: bool,
    line: Line,
    unread: usize,
    last: Option<Shown>,
}

#[tauri::command]
pub(crate) async fn taff_rooms() -> std::result::Result<Vec<RoomView>, String> {
    let rooms = rooms::load(&root()?).map_err(error_to_string)?;
    let view = |room: Room| {
        let live = with_live(&room.id, |live| (live.line, unread(&room, &live.messages), live.messages.last().cloned()));
        let (line, unread, last) = live.unwrap_or((Line::Offline, 0, None));
        RoomView {
            link: room.link(&server()),
            owner: room.owner_token.is_some(),
            id: room.id,
            name: room.name,
            my_name: room.my_name,
            line,
            unread,
            last,
        }
    };
    Ok(rooms.into_iter().map(view).collect())
}

#[tauri::command]
pub(crate) async fn taff_room_messages(id: String) -> std::result::Result<Vec<Shown>, String> {
    Ok(with_live(&id, |live| live.messages.clone()).unwrap_or_default())
}

/// Opens a discussion and returns its id.
#[tauri::command]
pub(crate) async fn taff_room_create(app: AppHandle, name: String, my_name: String) -> std::result::Result<String, String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Created {
        id: String,
        owner_token: String,
    }
    let answer = reqwest::Client::new()
        .post(format!("{}/v1/rooms", server()))
        .send()
        .await
        .map_err(|_| "offline")?;
    if !answer.status().is_success() {
        return Err(super::pages::refusal(answer.status()));
    }
    let created: Created = answer.json().await.map_err(|_| "failed")?;
    let room = Room::new(created.id, &name, created.owner_token, &my_name).map_err(error_to_string)?;
    enter(&app, room)
}

/// Joins the discussion of an invitation and returns its id.
#[tauri::command]
pub(crate) async fn taff_room_join(app: AppHandle, link: String, my_name: String) -> std::result::Result<String, String> {
    let room = Room::from_link(&server(), &link, &my_name).map_err(error_to_string)?;
    if find(&room.id).is_ok() {
        return Ok(room.id);
    }
    let address = format!("{}/v1/rooms/{}", server(), room.id);
    let answer = reqwest::get(address).await.map_err(|_| "offline")?;
    if answer.status() == reqwest::StatusCode::NOT_FOUND {
        return Err("room_closed".into());
    }
    let hello = room.seal(MessageKind::Joined, "", None).map_err(error_to_string)?;
    let id = enter(&app, room)?;
    with_live(&id, |live| live.outbox.send(hello));
    Ok(id)
}

fn enter(app: &AppHandle, room: Room) -> std::result::Result<String, String> {
    let id = room.id.clone();
    rooms::keep(&root()?, room.clone()).map_err(error_to_string)?;
    follow(app, room);
    Ok(id)
}

#[tauri::command]
pub(crate) async fn taff_room_send(id: String, kind: MessageKind, text: String, note: Option<String>) -> std::result::Result<(), String> {
    let body = find(&id)?.seal(kind, text.trim(), note).map_err(error_to_string)?;
    let sent = with_live(&id, |live| live.line == Line::Online && live.outbox.send(body).is_ok());
    if sent == Some(true) { Ok(()) } else { Err("offline".into()) }
}

/// The user saw every message received so far.
#[tauri::command]
pub(crate) async fn taff_room_seen(app: AppHandle, id: String) -> std::result::Result<(), String> {
    let mut room = find(&id)?;
    let last = with_live(&id, |live| live.messages.last().map(|shown| shown.n)).flatten().unwrap_or(0);
    if last > room.seen {
        room.seen = last;
        rooms::keep(&root()?, room).map_err(error_to_string)?;
        changed(&app);
        super::news::update(&app, false);
    }
    Ok(())
}

/// Leaves a discussion. The person who opened it closes it for everyone.
#[tauri::command]
pub(crate) async fn taff_room_leave(app: AppHandle, id: String) -> std::result::Result<(), String> {
    let room = find(&id)?;
    if let Some(token) = &room.owner_token {
        let address = format!("{}/v1/rooms/{id}", server());
        let answer = reqwest::Client::new().delete(address).bearer_auth(token).send().await.map_err(|_| "offline")?;
        if !answer.status().is_success() && answer.status() != reqwest::StatusCode::NOT_FOUND {
            return Err("failed".into());
        }
    }
    LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&id);
    rooms::forget(&root()?, &id).map_err(error_to_string)?;
    changed(&app);
    super::news::update(&app, false);
    Ok(())
}

fn changed(app: &AppHandle) {
    let _ = app.emit(CHANGED_EVENT, ());
}

/// Connects to every discussion of this computer.
pub(crate) fn spawn(app: &AppHandle) {
    let rooms = root().ok().and_then(|root| rooms::load(&root).ok()).unwrap_or_default();
    for room in rooms {
        follow(app, room);
    }
}

fn follow(app: &AppHandle, room: Room) {
    let (outbox, waiting) = mpsc::unbounded_channel();
    let live = Live { line: Line::Connecting, messages: Vec::new(), outbox };
    LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(room.id.clone(), live);
    let app = app.clone();
    let on_change = move |arrived: bool| {
        changed(&app);
        if arrived {
            super::news::update(&app, true);
        }
    };
    tauri::async_runtime::spawn(stay_connected(room, waiting, on_change));
}

#[derive(Deserialize)]
struct Batch {
    messages: Vec<Received>,
}

#[derive(Deserialize)]
struct Received {
    n: u64,
    at: u64,
    body: String,
}

/// Keeps the socket of one discussion open until it is closed or left. `on_change` is told whether a message of
/// someone else has just arrived.
async fn stay_connected(room: Room, mut waiting: mpsc::UnboundedReceiver<String>, on_change: impl Fn(bool) + Send + 'static) {
    let address = server().replacen("http", "ws", 1);
    let mut wait = Duration::from_secs(1);
    let set_line = |line: Line| {
        with_live(&room.id, |live| live.line = line);
        on_change(false);
    };
    loop {
        let last = with_live(&room.id, |live| live.messages.last().map(|shown| shown.n));
        let Some(last) = last else { return };
        let url = format!("{address}/v1/rooms/{}?after={}", room.id, last.unwrap_or(0));
        match tokio_tungstenite::connect_async(url).await {
            Ok((mut socket, _)) => {
                wait = Duration::from_secs(1);
                set_line(Line::Online);
                let mut ping = tokio::time::interval(PING_EVERY);
                loop {
                    tokio::select! {
                        frame = socket.next() => match frame {
                            Some(Ok(Frame::Text(text))) => {
                                if let Ok(batch) = serde_json::from_str::<Batch>(&text) {
                                    on_change(receive(&room, batch));
                                }
                            }
                            Some(Ok(Frame::Close(Some(reason)))) if u16::from(reason.code) == CLOSED => {
                                return set_line(Line::Closed);
                            }
                            Some(Ok(_)) => {}
                            Some(Err(_)) | None => break,
                        },
                        body = waiting.recv() => {
                            let Some(body) = body else { return };
                            if socket.send(Frame::text(body)).await.is_err() {
                                break;
                            }
                        }
                        _ = ping.tick() => {
                            if socket.send(Frame::text("ping")).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            }
            Err(tungstenite::Error::Http(answer)) if answer.status() == 404 => return set_line(Line::Closed),
            Err(err) => tracing::debug!("discussion not reachable: {err}"),
        }
        set_line(Line::Offline);
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(LONGEST_WAIT);
    }
}

/// Adds messages to the discussion. True when one of them is new to the user.
fn receive(room: &Room, batch: Batch) -> bool {
    let seen = find(&room.id).map_or(room.seen, |room| room.seen);
    with_live(&room.id, |live| {
        let known = live.messages.last().map_or(0, |shown| shown.n);
        let mut arrived = false;
        for Received { n, at, body } in batch.messages.into_iter().filter(|message| message.n > known) {
            let Some(message) = room.open(&body) else { continue };
            let shown = Shown { n, at, mine: message.author == room.author, message };
            arrived |= n > seen && !shown.mine && shown.message.kind != MessageKind::Joined;
            live.messages.push(shown);
        }
        arrived
    })
    .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn until(done: impl Fn() -> bool) {
        for _ in 0..200 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("nothing came");
    }

    /// Against a real server, as in `pages.rs`.
    #[tokio::test]
    #[ignore]
    async fn two_people_talk_then_the_owner_closes() {
        let created: Value = reqwest::Client::new().post(format!("{}/v1/rooms", server())).send().await.unwrap().json().await.unwrap();
        let token = created["ownerToken"].as_str().unwrap().to_string();
        let mine = Room::new(created["id"].as_str().unwrap().into(), "Sortie", token.clone(), "William").unwrap();
        // Both sides run in this process: the guest gets another key in the table of sockets.
        let mut guest = Room::from_link(&server(), &mine.link(&server()), "Julie").unwrap();
        let open = |room: &Room| {
            let (outbox, waiting) = mpsc::unbounded_channel();
            LIVE.lock().unwrap().insert(room.id.clone(), Live { line: Line::Connecting, messages: Vec::new(), outbox });
            waiting
        };
        let texts = |room: &Room| with_live(&room.id, |live| live.messages.iter().map(|shown| (shown.mine, shown.message.text.clone())).collect::<Vec<_>>()).unwrap();
        let line = |room: &Room| with_live(&room.id, |live| live.line).unwrap();

        tokio::spawn(stay_connected(mine.clone(), open(&mine), |_| {}));
        until(|| line(&mine) == Line::Online).await;
        let hello = guest.seal(MessageKind::Claaky, "Départ à 9 h", Some("Ça te va ?".into())).unwrap();
        let (mut socket, _) = tokio_tungstenite::connect_async(format!("{}/v1/rooms/{}", server().replacen("http", "ws", 1), guest.id)).await.unwrap();
        socket.send(Frame::text(hello)).await.unwrap();
        until(|| texts(&mine) == [(false, "Départ à 9 h".to_string())]).await;
        assert_eq!(with_live(&mine.id, |live| unread(&mine, &live.messages)), Some(1));
        with_live(&mine.id, |live| live.outbox.send(mine.seal(MessageKind::Text, "Oui", None).unwrap()));
        until(|| texts(&mine).last() == Some(&(true, "Oui".to_string()))).await;

        let closed = reqwest::Client::new().delete(format!("{}/v1/rooms/{}", server(), mine.id)).bearer_auth(token).send().await.unwrap();
        assert!(closed.status().is_success());
        until(|| line(&mine) == Line::Closed).await;
        guest.id = mine.id.clone();
        tokio::time::timeout(Duration::from_secs(5), stay_connected(guest.clone(), open(&guest), |_| {})).await.unwrap();
        assert!(line(&guest) == Line::Closed);
    }
}
