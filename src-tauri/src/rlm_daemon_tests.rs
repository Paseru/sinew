//! The daemon lifecycle must never hold the `SharedRlm` mutex across slow daemon IO, and must
//! stay correct when starts, restarts and shutdowns overlap. The daemon is a small fake that
//! binds Prime's socket after a delay and exits when a client sends it anything (`shutdown`).
use super::*;
use std::os::unix::fs::PermissionsExt;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Some sandboxes refuse connections to the `/tmp/ccp-*` sockets a real start uses; the fake
/// daemon cannot be reached there, so these tests skip instead of failing.
fn daemon_sockets_usable() -> bool {
    static PROBES: AtomicUsize = AtomicUsize::new(0);
    let dir = std::path::PathBuf::from("/tmp").join(format!(
        "ccp-{:08x}{:04x}",
        std::process::id(),
        PROBES.fetch_add(1, Ordering::SeqCst)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("d.sock");
    let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
    let usable = std::os::unix::net::UnixStream::connect(&path).is_ok();
    drop(listener);
    let _ = std::fs::remove_dir_all(&dir);
    if !usable {
        eprintln!("skipped: this sandbox refuses connections to /tmp/ccp-* sockets");
    }
    usable
}

fn shared() -> SharedRlm {
    Arc::new(Mutex::new(RlmRuntime::default()))
}

fn ids(list: &[&str]) -> Vec<String> {
    list.iter().map(|id| id.to_string()).collect()
}

fn scratch_dir() -> std::path::PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::path::PathBuf::from("/tmp").join(format!(
        "ccl-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::SeqCst)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn fake_daemon(start_delay_ms: u64) -> DaemonLaunch {
    let dir = scratch_dir();
    let python = std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .map(|dir| dir.join("python3"))
        .find(|path| path.is_file())
        .expect("python3 on PATH");
    let binary = dir.join("fake-prime-agent");
    let script = format!(
        "#!{}\nimport os, socket, sys, time\n\
         path = sys.argv[sys.argv.index('--daemon-socket') + 1]\n\
         time.sleep({})\n\
         server = socket.socket(socket.AF_UNIX)\nserver.bind(path)\nserver.listen(16)\n\
         while True:\n    client, _ = server.accept()\n    if client.recv(4096):\n        os._exit(0)\n    client.close()\n",
        python.display(),
        start_delay_ms as f64 / 1000.0,
    );
    std::fs::write(&binary, script).unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
    DaemonLaunch {
        binary,
        data_dir: dir.join("data"),
        uv_dir: None,
    }
}

/// What a command does: take the gate, then ensure the daemon.
async fn ensure(
    rlm: &SharedRlm,
    launch: &DaemonLaunch,
    providers: &[&str],
) -> (std::path::PathBuf, bool) {
    let _gate = daemon_gate(rlm).await;
    ensure_daemon(rlm, launch, ids(providers), &[], false)
        .await
        .unwrap()
}

async fn assert_lock_is_free(rlm: &SharedRlm) {
    tokio::time::timeout(Duration::from_millis(500), rlm.lock())
        .await
        .expect("the runtime lock was held across the daemon start or stop");
}

#[tokio::test]
async fn a_slow_daemon_start_does_not_hold_the_runtime_lock() {
    if !daemon_sockets_usable() {
        return;
    }
    let rlm = shared();
    let launch = Arc::new(fake_daemon(1500));
    let start = tokio::spawn({
        let (rlm, launch) = (rlm.clone(), launch.clone());
        async move { ensure(&rlm, &launch, &["anthropic"]).await }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !start.is_finished(),
        "the fake daemon should still be starting"
    );
    assert_lock_is_free(&rlm).await;
    let (socket, started) = start.await.unwrap();
    assert!(started);
    let runtime = rlm.lock().await;
    assert_eq!(
        runtime.sidecar.as_ref().map(|sidecar| &sidecar.socket),
        Some(&socket)
    );
    assert_eq!(runtime.providers, ids(&["anthropic"]));
    drop(runtime);
    shutdown_rlm(&rlm).await;
}

#[tokio::test]
async fn overlapping_commands_start_one_daemon() {
    if !daemon_sockets_usable() {
        return;
    }
    let rlm = shared();
    let launch = Arc::new(fake_daemon(400));
    let calls = (0..3).map(|_| {
        let (rlm, launch) = (rlm.clone(), launch.clone());
        tokio::spawn(async move { ensure(&rlm, &launch, &["anthropic"]).await })
    });
    let results = futures_util::future::join_all(calls)
        .await
        .into_iter()
        .map(Result::unwrap)
        .collect::<Vec<_>>();
    assert_eq!(results.iter().filter(|(_, started)| *started).count(), 1);
    assert!(results.iter().all(|(socket, _)| *socket == results[0].0));
    shutdown_rlm(&rlm).await;
}

#[tokio::test]
async fn a_provider_change_restarts_without_the_lock_and_drops_old_sessions() {
    if !daemon_sockets_usable() {
        return;
    }
    let rlm = shared();
    let (first_launch, second_launch) = (fake_daemon(0), fake_daemon(1200));
    let (first, _) = ensure(&rlm, &first_launch, &["anthropic"]).await;
    rlm.lock().await.sessions.insert(
        "c1".into(),
        RlmSession {
            id: "s1".into(),
            selection: None,
            compacts_at: None,
        },
    );
    let restart = tokio::spawn({
        let rlm = rlm.clone();
        async move { ensure(&rlm, &second_launch, &["anthropic", "openai"]).await }
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        !restart.is_finished(),
        "the second daemon should still be starting"
    );
    assert_lock_is_free(&rlm).await;
    {
        let runtime = rlm.lock().await;
        assert!(
            runtime.sidecar.is_none(),
            "the old daemon is detached while the new one starts"
        );
        assert!(runtime.sessions.is_empty());
    }
    let (second, started) = restart.await.unwrap();
    assert!(started);
    assert_ne!(first, second);
    assert_eq!(rlm.lock().await.providers, ids(&["anthropic", "openai"]));
    shutdown_rlm(&rlm).await;
}

#[tokio::test]
async fn a_shutdown_during_a_start_stops_the_new_daemon() {
    if !daemon_sockets_usable() {
        return;
    }
    let rlm = shared();
    let launch = Arc::new(fake_daemon(800));
    let start = tokio::spawn({
        let (rlm, launch) = (rlm.clone(), launch.clone());
        async move { ensure(&rlm, &launch, &["anthropic"]).await }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    shutdown_rlm(&rlm).await;
    let (_, started) = start.await.unwrap();
    assert!(started);
    let runtime = rlm.lock().await;
    assert!(
        runtime.sidecar.is_none(),
        "the daemon started by the interrupted command outlived the shutdown"
    );
    assert!(runtime.providers.is_empty());
}
