pub fn fetch_audio_bytes(url: &str) -> Result<Vec<u8>, String> {
    if !crate::services::bili::is_bilibili_url(url) {
        return Err(String::from("不支持的音频地址"));
    }
    let result = crate::services::proxy::agent().get(url)
        .header("User-Agent", crate::services::bili::USER_AGENT)
        .header("Referer", "https://www.bilibili.com/")
        .header("Origin", "https://www.bilibili.com")
        .call();
    let mut response = result.map_err(|error| format!("音频请求失败: {:?}", error))?;
    if response.status().as_u16() >= 400 {
        return Err(format!("音频请求失败: HTTP {}", response.status().as_u16()));
    }
    response
        .body_mut()
        .with_config()
        .limit(300 * 1024 * 1024)
        .read_to_vec()
        .map_err(|error| format!("读取音频失败: {:?}", error))
}
