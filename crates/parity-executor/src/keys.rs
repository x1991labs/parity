//! Key material: parsing, identifiers and generation.
//!
//! Three keys are involved, none of them shared secrets:
//!
//! | Key | Private half held by | Public half held by | Used for |
//! |---|---|---|---|
//! | Dispatch (Ed25519) | control plane | executor (pinned) | signing jobs and cancellations |
//! | Sealing (X25519) | executor | control plane | sealing a run's credentials to the executor |
//! | Executor (Ed25519) | executor | control plane | signing polls, progress and results |
//!
//! Every key is 32 bytes, written as standard base64.

use base64::Engine as _;
use ed25519_dalek::{SigningKey, VerifyingKey};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

pub fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub fn unb64(text: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .map_err(|_| "not valid base64".to_string())
}

fn key_bytes(text: &str, what: &str) -> Result<Zeroizing<[u8; 32]>, String> {
    let bytes = Zeroizing::new(unb64(text).map_err(|e| format!("{what}: {e}"))?);
    let array: [u8; 32] = bytes.as_slice().try_into().map_err(|_| format!("{what}: expected 32 bytes"))?;
    Ok(Zeroizing::new(array))
}

/// A short, stable name for a public key: the first 16 hex digits of its SHA-256.
pub fn key_id(public_key: &[u8; 32]) -> String {
    hex::encode(&Sha256::digest(public_key)[..8])
}

pub fn verifying_key(text: &str) -> Result<VerifyingKey, String> {
    let bytes = key_bytes(text, "Ed25519 public key")?;
    VerifyingKey::from_bytes(&bytes).map_err(|_| "Ed25519 public key: not a valid key".to_string())
}

pub fn signing_key(text: &str) -> Result<SigningKey, String> {
    Ok(SigningKey::from_bytes(&*key_bytes(text, "Ed25519 private key")?))
}

pub fn sealing_secret(text: &str) -> Result<crypto_box::SecretKey, String> {
    Ok(crypto_box::SecretKey::from(*key_bytes(text, "X25519 private key")?))
}

pub fn sealing_public(text: &str) -> Result<crypto_box::PublicKey, String> {
    Ok(crypto_box::PublicKey::from(*key_bytes(text, "X25519 public key")?))
}

/// 32 bytes from the operating system's generator.
pub fn random_bytes() -> Result<Zeroizing<[u8; 32]>, String> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    getrandom::fill(bytes.as_mut_slice()).map_err(|e| format!("the system random generator failed: {e}"))?;
    Ok(bytes)
}

pub fn random_hex(bytes: usize) -> Result<String, String> {
    let mut buffer = vec![0u8; bytes];
    getrandom::fill(&mut buffer).map_err(|e| format!("the system random generator failed: {e}"))?;
    Ok(hex::encode(buffer))
}

/// A new Ed25519 key pair as base64 `(private, public)`.
pub fn generate_signing_pair() -> Result<(Zeroizing<String>, String), String> {
    let seed = random_bytes()?;
    let key = SigningKey::from_bytes(&seed);
    Ok((Zeroizing::new(b64(seed.as_slice())), b64(key.verifying_key().as_bytes())))
}

/// A new X25519 key pair as base64 `(private, public)`.
pub fn generate_sealing_pair() -> Result<(Zeroizing<String>, String), String> {
    let seed = random_bytes()?;
    let secret = crypto_box::SecretKey::from(*seed);
    Ok((Zeroizing::new(b64(&secret.to_bytes())), b64(secret.public_key().as_bytes())))
}
