use super::{transfer, Control};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::thread;
use std::time::Duration;

struct Fixture {
    address: SocketAddr,
    file: PathBuf,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        // 空连接唤醒 accept，即使断言失败也能退出作用域内的服务线程。
        let _ = TcpStream::connect(self.address);
        let _ = fs::remove_file(&self.file);
        let _ = fs::remove_dir(self.file.parent().unwrap());
    }
}

fn with_http(
    respond: impl Fn(&str) -> String + Send,
    test: impl FnOnce(&[String], &Path),
) -> Vec<String> {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let urls = ["/main", "/backup"].map(|path| format!("http://{address}{path}"));
    let dir = std::env::temp_dir().join(format!("biu-transfer-{:016x}", rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    thread::scope(|scope| {
        let fixture = Fixture {
            address,
            file: dir.join("stream.part"),
        };
        let server = scope.spawn(move || {
            let mut requests = Vec::new();
            for socket in listener.incoming() {
                let mut socket = socket.unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut lines = BufReader::new(&socket).lines().map(Result::unwrap);
                let Some(first) = lines.next() else { break };
                let path = first.split_whitespace().nth(1).unwrap();
                let mut range = String::new();
                for header in lines.take_while(|line| !line.is_empty()) {
                    if let Some((name, value)) = header.split_once(':') {
                        if name.eq_ignore_ascii_case("range") {
                            range = value.trim().to_owned();
                        }
                    }
                }
                requests.push(format!("{path} {range}"));
                let _ = socket.write_all(respond(path).as_bytes());
            }
            requests
        });
        test(&urls, &fixture.file);
        drop(fixture);
        server.join().unwrap()
    })
}

fn reply(status: u16, range: &str, body: &str) -> String {
    let mut headers = format!("HTTP/1.1 {status} Test\r\nConnection: close\r\n");
    if !range.is_empty() {
        headers.push_str(&format!("Content-Range: bytes {range}\r\n"));
    }
    format!("{headers}Content-Length: {}\r\n\r\n{body}", body.len())
}

#[test]
fn probe_never_uses_a_partial_content_length_as_the_stream_size() {
    for bad in ["", "0-0/*", "1-1/6", "0-1/6", "0-0/0"] {
        let requests = with_http(
            |path| reply(206, if path == "/main" { bad } else { "0-0/6" }, "a"),
            |urls, _| {
                let size = transfer::measure(urls, &Control::default()).unwrap();
                assert_eq!(size, 6, "Content-Range: {bad:?}");
            },
        );
        assert_eq!(requests.first().unwrap(), "/main bytes=0-0");
        assert_eq!(requests.last().unwrap(), "/backup bytes=0-0");
    }
}

#[test]
fn fresh_and_resumed_downloads_use_bounded_ranges_on_both_urls() {
    for (offset, status) in [(0, 403), (2, 567)] {
        let requests = with_http(
            |path| {
                if path == "/main" {
                    reply(status, "", "")
                } else {
                    reply(206, &format!("{offset}-5/6"), &"abcdef"[offset..])
                }
            },
            |urls, file| {
                if offset > 0 {
                    fs::write(file, &b"abcdef"[..offset]).unwrap();
                }
                let mut progress = Vec::new();
                transfer::fetch(urls, file, 6, &Control::default(), |n| progress.push(n)).unwrap();
                assert_eq!(progress.last(), Some(&6));
                assert_eq!(fs::read(file).unwrap(), b"abcdef");
            },
        );
        assert_eq!(
            requests.first().unwrap(),
            &format!("/main bytes={offset}-5")
        );
        assert_eq!(
            requests.last().unwrap(),
            &format!("/backup bytes={offset}-5")
        );
    }
}

#[test]
fn short_or_truncated_response_cannot_finish_a_download() {
    let mut truncated = reply(206, "0-5/6", "abcdef");
    truncated.truncate(truncated.len() - 4);
    for response in [
        reply(206, "0-5/6", "ab"),
        truncated.replace("Content-Length: 6\r\n", ""),
        truncated,
    ] {
        with_http(
            |_| response.clone(),
            |urls, file| {
                let result = transfer::fetch(&urls[..1], file, 6, &Control::default(), |n| {
                    assert!(n < 6);
                });
                assert!(result.is_err());
            },
        );
    }
}

#[test]
fn wrong_range_or_full_length_leaves_existing_bytes_untouched() {
    for (status, range) in [(206, "1-4/6"), (206, "2-5/7"), (206, "2-4/6"), (200, "")] {
        with_http(
            |_| reply(status, range, "wxyz"),
            |urls, file| {
                fs::write(file, b"ab").unwrap();
                let result = transfer::fetch(&urls[..1], file, 6, &Control::default(), |_| {});
                assert!(result.is_err(), "status={status} range={range}");
                assert_eq!(fs::read(file).unwrap(), b"ab");
            },
        );
    }
}

#[test]
fn full_response_to_a_resume_replaces_instead_of_appending() {
    with_http(
        |_| reply(200, "", "abcdef"),
        |urls, file| {
            fs::write(file, b"xy").unwrap();
            transfer::fetch(urls, file, 6, &Control::default(), |_| {}).unwrap();
            assert_eq!(fs::read(file).unwrap(), b"abcdef");
        },
    );
}

#[test]
fn pause_and_cancel_during_a_failed_request_prevent_fallback() {
    for (probe, cancel) in [(true, true), (true, false), (false, true), (false, false)] {
        let control = Control::default();
        let flag = if cancel {
            &control.cancelled
        } else {
            &control.paused
        };
        let requests = with_http(
            |_| {
                flag.store(true, Ordering::SeqCst);
                reply(403, "", "")
            },
            |urls, file| {
                let err = if probe {
                    transfer::measure(urls, &control).unwrap_err()
                } else {
                    transfer::fetch(urls, file, 6, &control, |_| {}).unwrap_err()
                };
                assert_eq!(err.to_string(), control.check().unwrap_err());
            },
        );
        assert_eq!(requests.len(), 1);
        assert!(requests[0].starts_with("/main "));
    }
}

#[test]
fn disconnected_full_response_does_not_destroy_partial_file() {
    let mut response = reply(200, "", "abcdef");
    response.truncate(response.len() - 4);
    with_http(
        |_| response.clone(),
        |urls, file| {
            fs::write(file, b"abcde").unwrap();
            assert!(transfer::fetch(urls, file, 6, &Control::default(), |_| {}).is_err());
            assert_eq!(fs::read(file).unwrap(), b"abcde");
        },
    );
}

#[test]
fn pause_cannot_commit_unvalidated_chunked_bytes() {
    with_http(
        |_| {
            "HTTP/1.1 206 Test\r\nConnection: close\r\nContent-Range: bytes 0-5/6\r\n\r\nabcdef!"
                .into()
        },
        |urls, file| {
            let control = Control::default();
            let result = transfer::fetch(&urls[..1], file, 6, &control, |n| {
                if n == 6 {
                    control.paused.store(true, Ordering::SeqCst)
                }
            });
            assert!(result.is_err());
            assert!(transfer::length(file).unwrap() < 6);
        },
    );
}

#[test]
fn multiple_parts_continue_on_backup_from_last_validated_byte() {
    let calls = std::sync::atomic::AtomicUsize::new(0);
    let chunk = transfer::PART_BYTES as usize;
    let first = "a".repeat(chunk);
    let requests = with_http(
        |path| match calls.fetch_add(1, Ordering::SeqCst) {
            0 => reply(206, &format!("0-{}/{}", chunk - 1, chunk + 3), &first),
            _ if path == "/main" => reply(567, "", ""),
            _ => reply(206, &format!("{chunk}-{}/{}", chunk + 2, chunk + 3), "xyz"),
        },
        |urls, file| {
            transfer::fetch(urls, file, (chunk + 3) as u64, &Control::default(), |_| {}).unwrap();
            let contents = fs::read(file).unwrap();
            assert_eq!(&contents[..chunk], first.as_bytes());
            assert_eq!(&contents[chunk..], b"xyz");
        },
    );
    assert_eq!(
        requests,
        [
            format!("/main bytes=0-{}", chunk - 1),
            format!("/main bytes={chunk}-{}", chunk + 2),
            format!("/backup bytes={chunk}-{}", chunk + 2)
        ]
    );
}

#[test]
fn refresh_preserves_only_a_verified_prefix_of_the_same_resource() {
    use super::{prepare_file, resource_key};

    let key = resource_key("https://one.example/a.m4s?old", "aac", 6);
    assert_eq!(key, resource_key("https://two.example/a.m4s?new", "aac", 6));
    assert_ne!(key, resource_key("https://one.example/a.m4s", "flac", 6));
    assert_ne!(key, resource_key("https://one.example/a.m4s", "aac", 7));
    let other = resource_key("https://one.example/b.m4s", "aac", 6);
    with_http(
        |_| unreachable!(),
        |_, file| {
            fs::write(file, b"xy").unwrap();
            assert_eq!(prepare_file(file, Some(&key), &key, 6).unwrap(), 2);
            assert_eq!(prepare_file(file, Some(&key), &other, 6).unwrap(), 0);
            assert_eq!(transfer::length(file).unwrap(), 0);
            fs::write(file, b"abcdef!").unwrap();
            assert_eq!(prepare_file(file, Some(&key), &key, 6).unwrap(), 0);
            assert!(!super::stream_is_complete(7, 6));
        },
    );
}

#[test]
fn only_keep_alternates_of_the_selected_track() {
    let dash = serde_json::json!({"audio":[
        {"base_url":"https://other.example/other","bandwidth":42},
        {"baseUrl":"https://one.example/a","base_url":"https://one.example/a","bandwidth":64,
         "backupUrl":["", "https://two.example/a"],"backup_url":["not a URL","https://three.example/a"]}
    ]});
    let selected = super::audio_stream_from_dash(&dash).unwrap();
    assert_eq!(
        selected.urls,
        [
            "https://one.example/a",
            "https://two.example/a",
            "https://three.example/a"
        ]
    );
    let legacy: super::DownloadTask = serde_json::from_value(serde_json::json!({
        "audioUrl":"old-audio","videoUrl":"old-video","id":"a","status":"downloadPaused"
    }))
    .unwrap();
    let stored = serde_json::to_value(legacy).unwrap();
    assert!(stored.get("audioUrl").is_none() && stored.get("videoUrl").is_none());
}
