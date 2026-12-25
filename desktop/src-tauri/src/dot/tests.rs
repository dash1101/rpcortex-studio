//! A Dot of the test's own, on a socket in a folder of the test's own.

use super::{socket, talk::*};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::watch;
use tokio::time::{sleep, timeout};

const FRAME: Rect = Rect { x: 10, y: -20, w: 1200, h: 800 };

fn place(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("rpc-studio-dot-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d.join("s")
}

fn start(at: &std::path::Path, uid: u32) -> (watch::Sender<State>, tokio::task::JoinHandle<()>) {
    let (tx, rx) = watch::channel(State::default());
    let at = at.to_path_buf();
    (tx, tokio::spawn(async move { run(rx, || socket::connect(&at, uid), None).await }))
}

fn with(kind: Kind) -> State {
    State { device: Some(kind), window: Some(FRAME) }
}

async fn accept(l: &UnixListener) -> BufReader<UnixStream> {
    BufReader::new(timeout(AGAIN * 3, l.accept()).await.expect("he was not called").unwrap().0)
}

/// The next line, or "" when the other side hung up.
async fn next(r: &mut BufReader<UnixStream>) -> String {
    let mut s = String::new();
    timeout(Duration::from_secs(3), r.read_line(&mut s)).await.expect("nothing was said").unwrap();
    s
}

async fn silent(r: &mut BufReader<UnixStream>, ms: u64) -> bool {
    timeout(Duration::from_millis(ms), r.read_line(&mut String::new())).await.is_err()
}

#[test]
fn what_is_said() {
    let moved = Rect { x: 11, ..FRAME };
    let say = |a: State, b: State| line(a, b).unwrap_or_default();
    let none = State::default();
    assert_eq!(say(none, none), "");
    assert_eq!(say(none, with(Kind::D2)), "DOT/1 connected kind=d2 window=10,-20,1200,800\n");
    assert_eq!(say(none, State { device: Some(Kind::D1), window: None }), "DOT/1 connected kind=d1\n");
    assert_eq!(say(with(Kind::D2), with(Kind::D2)), "");
    assert_eq!(say(with(Kind::D2), State { device: Some(Kind::D2), window: Some(moved) }), "DOT/1 update window=11,-20,1200,800\n");
    assert_eq!(say(with(Kind::D2), State { device: Some(Kind::D2), window: None }), "", "minimized: he keeps the place he knows");
    assert_eq!(say(with(Kind::Other), State { device: Some(Kind::RPCortex), window: None }), "DOT/1 connected kind=rpcortex window=10,-20,1200,800\n");
    assert_eq!(say(with(Kind::RPCortex), none), "DOT/1 gone kind=rpcortex\n");
    let far = Rect { x: -99_999, y: -99_999, w: 99_999, h: 99_999 };
    assert!(say(none, State { device: Some(Kind::RPCortex), window: Some(far) }).len() <= 200, "the longest line fits");
}

/// The page can send only one of the four words.
#[test]
fn a_kind_is_one_of_four_words() {
    let k = |s: &str| serde_json::from_value::<Kind>(serde_json::json!(s)).ok();
    assert_eq!([k("d1"), k("d2"), k("rpcortex"), k("other")], [Some(Kind::D1), Some(Kind::D2), Some(Kind::RPCortex), Some(Kind::Other)]);
    for bad in ["", "D2", "d2 serial=E6614", "d2\nDOT/1 gone", "phylax_d2"] {
        assert_eq!(k(bad), None, "{bad:?}");
    }
}

#[tokio::test]
async fn a_whole_visit() {
    let at = place("visit");
    let l = UnixListener::bind(&at).unwrap();
    let (tx, _t) = start(&at, socket::me());
    assert!(timeout(Duration::from_millis(400), l.accept()).await.is_err(), "no device, no connection");
    tx.send_replace(with(Kind::Other));
    let mut r = accept(&l).await;
    assert_eq!(next(&mut r).await, "DOT/1 connected kind=other window=10,-20,1200,800\n");
    tx.send_replace(with(Kind::D2));
    assert_eq!(next(&mut r).await, "DOT/1 connected kind=d2 window=10,-20,1200,800\n");
    tx.send_replace(State { device: Some(Kind::D2), window: Some(Rect { x: 50, ..FRAME }) });
    assert_eq!(next(&mut r).await, "DOT/1 update window=50,-20,1200,800\n");
    assert!(silent(&mut r, 500).await, "nothing changed, nothing said");
    tx.send_replace(State::default());
    assert_eq!(next(&mut r).await, "DOT/1 gone kind=d2\n");
    assert_eq!(next(&mut r).await, "", "and the connection ends with it");
    tx.send_replace(with(Kind::D1));
    assert_eq!(next(&mut accept(&l).await).await, "DOT/1 connected kind=d1 window=10,-20,1200,800\n", "the next device, at once");
}

#[tokio::test]
async fn quick_changes_are_few_messages_and_the_last_one_counts() {
    let at = place("quick");
    let l = UnixListener::bind(&at).unwrap();
    let (tx, _t) = start(&at, socket::me());
    let began = Instant::now();
    tx.send_replace(with(Kind::D2));
    let mut r = accept(&l).await;
    // A window dragged about for a second and a half.
    for x in 0..500 {
        tx.send_replace(State { device: Some(Kind::D2), window: Some(Rect { x, ..FRAME }) });
        sleep(Duration::from_millis(3)).await;
    }
    let mut lines = vec![];
    while !lines.last().is_some_and(|l: &String| l.contains("window=499,")) {
        lines.push(next(&mut r).await);
        assert!(!lines.last().unwrap().is_empty(), "the connection ended");
    }
    let most = began.elapsed().as_millis() / PACE.as_millis() + 2;
    assert!(lines.len() as u128 <= most, "{} messages, at most {most}", lines.len());
    // A cable with a bad contact, that stays in at the end; then out.
    for _ in 0..200 {
        tx.send_replace(State::default());
        tx.send_replace(with(Kind::D2));
    }
    assert_eq!(next(&mut r).await, "DOT/1 update window=10,-20,1200,800\n");
    assert!(silent(&mut r, 500).await);
    tx.send_replace(State::default());
    assert_eq!(next(&mut r).await, "DOT/1 gone kind=d2\n");
}

#[tokio::test]
async fn dot_starts_late_and_starts_again() {
    let at = place("late");
    let (tx, _t) = start(&at, socket::me());
    tx.send_replace(with(Kind::Other));
    sleep(Duration::from_millis(300)).await;
    tx.send_replace(with(Kind::D2));
    let l = UnixListener::bind(&at).unwrap();
    let mut r = accept(&l).await;
    assert_eq!(next(&mut r).await, "DOT/1 connected kind=d2 window=10,-20,1200,800\n", "how it is now, not how it began");
    // He stops, with nothing being said at the time, and comes back.
    drop((r, l));
    std::fs::remove_file(&at).unwrap();
    sleep(Duration::from_millis(300)).await;
    let l = UnixListener::bind(&at).unwrap();
    assert_eq!(next(&mut accept(&l).await).await, "DOT/1 connected kind=d2 window=10,-20,1200,800\n");
}

#[tokio::test]
async fn he_hangs() {
    let at = place("hangs");
    // Taken, and then never read: the state goes on changing, and nobody waits.
    let l = std::os::unix::net::UnixListener::bind(&at).unwrap();
    let (tx, mut rx) = watch::channel(with(Kind::D2));
    let (ours, _his) = tokio::io::duplex(64);
    let t = tokio::spawn(async move { talk(ours, &mut rx, None).await });
    let began = Instant::now();
    for x in 0..1000 {
        tx.send_replace(State { device: Some(Kind::D2), window: Some(Rect { x, ..FRAME }) });
    }
    assert!(began.elapsed() < Duration::from_millis(100), "changing the state waits for nobody");
    sleep(PACE * 2).await;
    tx.send_replace(with(Kind::D2));       // he has room for the first line only
    assert_eq!(timeout(Duration::from_secs(3), t).await.expect("still waiting for him").unwrap(), End::His);
    // Never taken: his queue fills, and the next try fails instead of waiting.
    let mut held = vec![];
    let full = loop {
        match timeout(Duration::from_secs(1), socket::connect(&at, socket::me())).await.expect("connecting waits") {
            Some(s) => held.push(s),
            None => break held.len(),
        }
        assert!(held.len() < 10_000);
    };
    assert!(full > 0);
    drop(l);
}

#[tokio::test]
async fn somebody_else_hears_nothing() {
    let at = place("other");
    let l = UnixListener::bind(&at).unwrap();
    // The listener is this account's; what is looked for is another one's.
    let (tx, _t) = start(&at, socket::me() + 1);
    tx.send_replace(with(Kind::D2));
    let mut said = vec![];
    timeout(Duration::from_secs(3), accept(&l).await.read_to_end(&mut said)).await.expect("the connection stayed open").unwrap();
    assert_eq!(said, b"");
    assert!(socket::connect(&at, socket::me() + 1).await.is_none());
    assert!(socket::connect(&at, socket::me()).await.is_some());
}

#[tokio::test]
async fn what_he_says_is_thrown_away() {
    let at = place("talks");
    let l = UnixListener::bind(&at).unwrap();
    let (tx, _t) = start(&at, socket::me());
    tx.send_replace(with(Kind::D2));
    let mut r = accept(&l).await;
    next(&mut r).await;
    // Some rubbish, half a message, no text at all: ignored.
    r.write_all(b"DOT/1 gone kind=d2\n{\"open\":\"/etc/passwd\"}\n\xff\xfe\0").await.unwrap();
    tx.send_replace(with(Kind::D1));
    assert_eq!(next(&mut r).await, "DOT/1 connected kind=d1 window=10,-20,1200,800\n");
    // Without an end: hung up on.
    let junk = [b'x'; 1024];
    for _ in 0..200 {
        if !matches!(timeout(Duration::from_secs(1), r.write_all(&junk)).await, Ok(Ok(()))) {
            break;
        }
    }
    let mut rest = vec![];
    let ended = timeout(Duration::from_secs(2), r.read_to_end(&mut rest)).await.expect("still listening to him");
    assert!(ended.is_err() || rest.is_empty());
}

#[tokio::test]
async fn studio_closes() {
    let at = place("closing");
    let l = UnixListener::bind(&at).unwrap();
    let (tx, t) = start(&at, socket::me());
    tx.send_replace(with(Kind::D2));
    let mut r = accept(&l).await;
    next(&mut r).await;
    drop(tx);
    assert_eq!(next(&mut r).await, "", "he sees the connection end");
    timeout(Duration::from_secs(1), t).await.expect("the task ends").unwrap();
}

/// The Windows way, where the pipe cannot be read: an empty word now and then finds out.
#[tokio::test]
async fn a_line_that_can_only_be_written() {
    let (tx, mut rx) = watch::channel(with(Kind::D2));
    let (ours, his) = tokio::io::duplex(1024);
    let t = tokio::spawn(async move { talk(ours, &mut rx, Some(Duration::from_millis(100))).await });
    let mut r = BufReader::new(his);
    let mut s = String::new();
    r.read_line(&mut s).await.unwrap();
    r.read_line(&mut s).await.unwrap();
    assert_eq!(s, "DOT/1 connected kind=d2 window=10,-20,1200,800\nDOT/1 update\n");
    drop(r);
    assert_eq!(timeout(Duration::from_secs(2), t).await.expect("noticed").unwrap(), End::His);
    drop(tx);
}
