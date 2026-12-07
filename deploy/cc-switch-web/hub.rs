use super::*;
use std::{error::Error, io::ErrorKind, time::Duration};
use tokio::{io::AsyncReadExt, net::UnixStream};

struct Failure(String, &'static str, Option<u16>);

fn invalid() -> Failure {
    Failure(
        "请检查卡片的模型、Responses 接口地址和密钥。".into(),
        "configurationError",
        None,
    )
}

fn network(error: reqwest::Error, address: &str) -> Failure {
    let mut cause = error.source();
    while let Some(err) = cause {
        if err
            .downcast_ref::<std::io::Error>()
            .is_some_and(|e| e.kind() == ErrorKind::ConnectionRefused)
        {
            return Failure(
                format!("{address} 拒绝连接，请核对服务是否已启动以及端口是否正确。"),
                "connectionRefused",
                None,
            );
        }
        cause = err.source();
    }
    if error.is_timeout() {
        Failure("等待供应商回复超时。".into(), "timeout", None)
    } else {
        Failure(
            format!("连接 {address} 时发生网络错误。"),
            "connectionFailed",
            None,
        )
    }
}

fn rejection(status: u16, body: &[u8]) -> Failure {
    let data = String::from_utf8_lossy(body).to_ascii_lowercase();
    let (message, category) = if [
        "model_not_found",
        "unknown provider for model",
        "unknown model",
        "model not found",
    ]
    .iter()
    .any(|s| data.contains(s))
    {
        (
            "供应商找不到卡片所选模型，请核对模型名称。",
            "modelNotFound",
        )
    } else {
        match status {
            401 | 403 => (
                "供应商拒绝访问，请核对密钥和模型权限。",
                "authenticationFailed",
            ),
            404 | 405 => (
                "供应商未提供此 Responses 接口，请核对卡片地址。",
                "invalidEndpoint",
            ),
            429 => (
                "供应商暂时限制了请求，请查看额度或稍后重试。",
                "quotaExceeded",
            ),
            _ => ("供应商未能完成此次模型请求。", "upstreamError"),
        }
    };
    Failure(message.into(), category, Some(status))
}

async fn original(socket: &str) -> Result<(), Failure> {
    let broken = |_| {
        Failure(
            "无法读取 Hub 原有登录的检测结果。".into(),
            "hubCheckUnavailable",
            None,
        )
    };
    let stream = UnixStream::connect(socket).await.map_err(broken)?;
    let mut verdict = String::new();
    stream
        .take(48)
        .read_to_string(&mut verdict)
        .await
        .map_err(broken)?;
    match verdict.trim() {
        "ok" => Ok(()),
        "login" => Err(Failure(
            "Hub 原有登录需要重新登录。".into(),
            "authenticationFailed",
            None,
        )),
        "timeout" => Err(Failure(
            "等待 Hub 原有登录返回模型回复超时。".into(),
            "timeout",
            None,
        )),
        _ => Err(Failure(
            "Hub 原有登录未能完成模型请求。".into(),
            "hubRequestFailed",
            None,
        )),
    }
}

async fn custom(
    provider: &Provider,
    config: &StreamCheckConfig,
    model: &mut String,
) -> Result<(), Failure> {
    let raw = provider.settings_config["config"]
        .as_str()
        .ok_or_else(invalid)?;
    let parsed: toml::Value = toml::from_str(raw).map_err(|_| invalid())?;
    let field = |name| {
        parsed
            .get(name)
            .and_then(toml::Value::as_str)
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(invalid)
    };
    *model = field("model")?.to_owned();
    let selected = field("model_provider")?;
    let spec = parsed
        .get("model_providers")
        .and_then(|v| v.get(selected))
        .ok_or_else(invalid)?;
    if spec
        .get("wire_api")
        .is_some_and(|wire| wire.as_str() != Some("responses"))
    {
        return Err(invalid());
    }
    let base = spec
        .get("base_url")
        .and_then(toml::Value::as_str)
        .ok_or_else(invalid)?;
    let url = Url::parse(base).map_err(|_| invalid())?;
    let host = url.host_str().ok_or_else(invalid)?;
    let local = matches!(host, "127.0.0.1" | "localhost" | "[::1]");
    if !(url.scheme() == "https" || (local && url.scheme() == "http"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    let address = format!(
        "{}:{}",
        host,
        url.port_or_known_default().ok_or_else(invalid)?
    );
    let key = codex_api_key(provider).map_err(|_| invalid())?;
    if [&key[..], &provider.name, model.as_str(), selected, base]
        .iter()
        .any(|v| v.trim().is_empty() || v.chars().any(char::is_control))
    {
        return Err(invalid());
    }
    let mut body = json!({"model": model, "input": [{"role": "user", "content": config.test_prompt}], "store": false, "stream": true});
    if let Some(effort) = parsed
        .get("model_reasoning_effort")
        .and_then(toml::Value::as_str)
    {
        if matches!(
            effort,
            "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra"
        ) {
            body["reasoning"] = json!({"effort": effort});
        }
    }
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| invalid())?;
    let mut response = client
        .post(format!("{}/responses", base.trim_end_matches('/')))
        .bearer_auth(key)
        .header(ACCEPT, "text/event-stream")
        .json(&body)
        .send()
        .await
        .map_err(|e| network(e, &address))?;
    let status = response.status().as_u16();
    let mut buffer = Vec::new();
    if !(200..300).contains(&status) {
        while let Some(chunk) = response.chunk().await.map_err(|e| network(e, &address))? {
            let remaining = 8192 - buffer.len();
            buffer.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
            if buffer.len() == 8192 {
                break;
            }
        }
        return Err(rejection(status, &buffer));
    }
    let incomplete = || {
        Failure(
            "Responses 数据流结束，但未收到完整的模型回复。".into(),
            "streamError",
            Some(status),
        )
    };
    let mut text_seen = false;
    while let Some(chunk) = response.chunk().await.map_err(|e| network(e, &address))? {
        for part in chunk.split_inclusive(|b| *b == b'\n') {
            if buffer.len() + part.len() > 1024 * 1024 {
                return Err(incomplete());
            }
            buffer.extend_from_slice(part);
            if !part.ends_with(b"\n") {
                continue;
            }
            if let Some(line) = buffer.strip_prefix(b"data:") {
                if let Ok(event) = serde_json::from_slice::<Value>(line) {
                    match event["type"].as_str() {
                        Some("response.output_text.delta") => {
                            text_seen |= event["delta"].as_str().is_some_and(|s| !s.is_empty())
                        }
                        Some("response.completed") => {
                            let has_output = event
                                .pointer("/response/output")
                                .and_then(Value::as_array)
                                .into_iter()
                                .flatten()
                                .filter_map(|i| i["content"].as_array())
                                .flatten()
                                .any(|p| {
                                    p["type"] == "output_text"
                                        && p["text"].as_str().is_some_and(|s| !s.is_empty())
                                });
                            return if text_seen || has_output {
                                Ok(())
                            } else {
                                Err(incomplete())
                            };
                        }
                        Some("response.failed" | "error") => return Err(rejection(status, line)),
                        Some("response.incomplete") => return Err(incomplete()),
                        _ => {}
                    }
                }
            }
            buffer.clear();
        }
    }
    Err(incomplete())
}

pub(super) async fn check(
    provider: &Provider,
    config: &StreamCheckConfig,
    socket: &str,
) -> StreamCheckResult {
    let start = Instant::now();
    let mut model = String::new();
    let is_original = provider.id == "hub-original-login";
    let probe = async {
        if is_original {
            model = "Hub 默认模型".into();
            original(socket).await
        } else {
            custom(provider, config, &mut model).await
        }
    };
    let verdict = tokio::time::timeout(Duration::from_secs(config.timeout_secs), probe)
        .await
        .unwrap_or_else(|_| Err(Failure("等待模型回复超时。".into(), "timeout", None)));
    let ms = start.elapsed().as_millis() as u64;
    let mut result = match verdict {
        Ok(()) => StreamCheckResult {
            status: if ms > config.degraded_threshold_ms {
                HealthStatus::Degraded
            } else {
                HealthStatus::Operational
            },
            success: true,
            message: "已收到完整模型回复。".into(),
            response_time_ms: None,
            http_status: if is_original { None } else { Some(200) },
            model_used: model,
            tested_at: chrono::Utc::now().timestamp(),
            retry_count: 0,
            error_category: None,
        },
        Err(Failure(message, category, http)) => {
            failed(&model, &message, http, Some(category.into()), 0)
        }
    };
    result.response_time_ms = Some(ms);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::post, Json, Router};

    #[tokio::test]
    async fn checks_selected_responses_model_and_rejects_incomplete_streams() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let routes = Router::new().route("/v1/responses", post(|Json(body): Json<Value>| async move {
            assert_eq!(body["stream"], true);
            assert_eq!(body["store"], false);
            assert_eq!(body["reasoning"]["effort"], "low");
            let stream = match body["model"].as_str().unwrap() {
                "working" => "data: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\n\ndata: {\"type\":\"response.completed\"}\n\n",
                "partial" => "data: {\"type\":\"response.created\"}\n\n",
                "missing" => "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"model_not_found\"}}}\n\n",
                _ => panic!("unexpected model"),
            };
            ([("content-type", "text/event-stream")], stream)
        }));
        let server = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        for (model, error) in [
            ("working", None),
            ("partial", Some("streamError")),
            ("missing", Some("modelNotFound")),
        ] {
            let config = format!("model='{model}'\nmodel_provider='chosen'\nmodel_reasoning_effort='low'\n[model_providers.unused]\nbase_url='http://localhost:1'\n[model_providers.chosen]\nbase_url='http://{address}/v1'\n");
            let provider = serde_json::from_value(json!({
                "id":"fixture","name":"fixture","settingsConfig":{"auth":{"OPENAI_API_KEY":"test"},"config":config}
            })).unwrap();
            let result = check(&provider, &StreamCheckConfig::default(), "").await;
            assert_eq!(result.model_used, model);
            assert_eq!(result.success, error.is_none(), "{}", result.message);
            assert_eq!(result.error_category.as_deref(), error);
        }
        server.abort();
    }
}
