//! 本地敏感数据保护：Windows 使用当前用户 DPAPI，其他平台回退到 AES-256-CBC（防直接读取的混淆级保护）。

const DPAPI_MAGIC: &[u8] = b"BIUDPAPI1";
const AES_MAGIC: &[u8] = b"BIUAESC1";
const FALLBACK_KEY: &[u8] = b"biu-local-secrets-v1";

fn aes_key() -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(FALLBACK_KEY).into()
}

#[cfg(not(windows))]
fn aes_encrypt(plain: &[u8]) -> Result<Vec<u8>, String> {
    use aes::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyIvInit};
    type Encryptor = cbc::Encryptor<aes::Aes256>;
    let iv: [u8; 16] = rand::random::<u128>().to_be_bytes();
    let cipher =
        Encryptor::new_from_slices(&aes_key(), &iv).map_err(|_| String::from("加密初始化失败"))?;
    let encrypted = cipher.encrypt_padded_vec_mut::<Pkcs7>(plain);
    let mut out = Vec::with_capacity(16 + encrypted.len());
    out.extend_from_slice(&iv);
    out.extend_from_slice(&encrypted);
    Ok(out)
}

fn aes_decrypt(data: &[u8]) -> Option<Vec<u8>> {
    use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
    type Decryptor = cbc::Decryptor<aes::Aes256>;
    if data.len() < 32 || !(data.len() - 16).is_multiple_of(16) {
        return None;
    }
    let iv = &data[..16];
    let mut body = data[16..].to_vec();
    let cipher = Decryptor::new_from_slices(&aes_key(), iv).ok()?;
    let plain = cipher.decrypt_padded_mut::<Pkcs7>(&mut body).ok()?;
    Some(plain.to_vec())
}

#[cfg(windows)]
fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::{HLOCAL, LocalFree};
    use windows::Win32::Security::Cryptography::{CryptProtectData, CRYPT_INTEGER_BLOB};
    let input = CRYPT_INTEGER_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptProtectData(
            &input,
            windows::core::PCWSTR::null(),
            None,
            None,
            None,
            0,
            &mut output,
        )
    }
    .map_err(|error| format!("DPAPI 加密失败: {error}"))?;
    let result =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        let _ = LocalFree(Some(HLOCAL(output.pbData as *mut _)));
    }
    Ok(result)
}

#[cfg(windows)]
fn dpapi_unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::{HLOCAL, LocalFree};
    use windows::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe { CryptUnprotectData(&input, None, None, None, None, 0, &mut output) }
        .map_err(|error| format!("DPAPI 解密失败: {error}"))?;
    let result =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        let _ = LocalFree(Some(HLOCAL(output.pbData as *mut _)));
    }
    Ok(result)
}

pub fn seal(plain: &[u8]) -> Result<Vec<u8>, String> {
    #[cfg(windows)]
    {
        let protected = dpapi_protect(plain)?;
        let mut out = Vec::with_capacity(DPAPI_MAGIC.len() + protected.len());
        out.extend_from_slice(DPAPI_MAGIC);
        out.extend_from_slice(&protected);
        Ok(out)
    }
    #[cfg(not(windows))]
    {
        let encrypted = aes_encrypt(plain)?;
        let mut out = Vec::with_capacity(AES_MAGIC.len() + encrypted.len());
        out.extend_from_slice(AES_MAGIC);
        out.extend_from_slice(&encrypted);
        Ok(out)
    }
}

pub fn open(sealed: &[u8]) -> Option<Vec<u8>> {
    if let Some(rest) = sealed.strip_prefix(DPAPI_MAGIC) {
        #[cfg(windows)]
        {
            return dpapi_unprotect(rest).ok();
        }
        #[cfg(not(windows))]
        {
            let _ = rest;
            return None;
        }
    }
    if let Some(rest) = sealed.strip_prefix(AES_MAGIC) {
        return aes_decrypt(rest);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{open, seal};

    #[test]
    fn seal_roundtrip() {
        let plain = br#"{"a":1,"secret":"token"}"#;
        let sealed = seal(plain).expect("seal");
        assert_ne!(sealed.as_slice(), plain.as_slice());
        assert_eq!(open(&sealed).as_deref(), Some(&plain[..]));
        assert!(open(b"plain json").is_none());
        assert!(open(&sealed[..sealed.len() - 1]).is_none());
    }
}
