//! 4-member E2EE group encryption using RFC 7748 X25519 key agreement + SHA-256 KDF + AES-256-GCM (ring).

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM},
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::PartyError;

// --- Constant-time RFC 7748 X25519 (TweetNaCl GF(2^255 - 19) field arithmetic) ---

type Fe = [i64; 16];

const FE_ZERO: Fe = [0; 16];
const FE_ONE: Fe = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const FE_121665: Fe = [0xdb41, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const X25519_BASEPOINT: [u8; 32] = [
    9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0,
];

fn car25519(o: &mut Fe) {
    for i in 0..16 {
        o[i] += 1 << 16;
        let c = o[i] >> 16;
        o[(i + 1) * usize::from(i < 15)] += c - 1 + 37 * (c - 1) * i64::from(i == 15);
        o[i] -= c << 16;
    }
}

fn sel25519(p: &mut Fe, q: &mut Fe, b: i64) {
    let c = !(b - 1);
    for i in 0..16 {
        let t = c & (p[i] ^ q[i]);
        p[i] ^= t;
        q[i] ^= t;
    }
}

fn unpack25519(n: &[u8; 32]) -> Fe {
    let mut o = FE_ZERO;
    for i in 0..16 {
        o[i] = i64::from(n[2 * i]) + (i64::from(n[2 * i + 1]) << 8);
    }
    o[15] &= 0x7fff;
    o
}

fn pack25519(n: &Fe) -> [u8; 32] {
    let mut t = *n;
    car25519(&mut t);
    car25519(&mut t);
    car25519(&mut t);
    let mut m = FE_ZERO;
    for _ in 0..2 {
        m[0] = t[0] - 0xffed;
        for i in 1..15 {
            m[i] = t[i] - 0xffff - ((m[i - 1] >> 16) & 1);
            m[i - 1] &= 0xffff;
        }
        m[15] = t[15] - 0x7fff - ((m[14] >> 16) & 1);
        let b = (m[15] >> 16) & 1;
        m[14] &= 0xffff;
        sel25519(&mut t, &mut m, 1 - b);
    }
    let mut out = [0u8; 32];
    for i in 0..16 {
        out[2 * i] = (t[i] & 0xff) as u8;
        out[2 * i + 1] = ((t[i] >> 8) & 0xff) as u8;
    }
    out
}

fn fe_add(a: &Fe, b: &Fe) -> Fe {
    let mut o = FE_ZERO;
    for i in 0..16 {
        o[i] = a[i] + b[i];
    }
    o
}

fn fe_sub(a: &Fe, b: &Fe) -> Fe {
    let mut o = FE_ZERO;
    for i in 0..16 {
        o[i] = a[i] - b[i];
    }
    o
}

fn fe_mul(a: &Fe, b: &Fe) -> Fe {
    let mut t = [0i64; 31];
    for i in 0..16 {
        for j in 0..16 {
            t[i + j] += a[i] * b[j];
        }
    }
    for i in 0..15 {
        t[i] += 38 * t[i + 16];
    }
    let mut o = FE_ZERO;
    o.copy_from_slice(&t[..16]);
    car25519(&mut o);
    car25519(&mut o);
    o
}

fn fe_sq(a: &Fe) -> Fe {
    fe_mul(a, a)
}

fn fe_inv(i: &Fe) -> Fe {
    let mut c = *i;
    for a in (0..=253).rev() {
        c = fe_sq(&c);
        if a != 2 && a != 4 {
            c = fe_mul(&c, i);
        }
    }
    c
}

fn x25519(scalar: &[u8; 32], point: &[u8; 32]) -> [u8; 32] {
    let mut z = *scalar;
    z[0] &= 248;
    z[31] = (z[31] & 127) | 64;

    let x = unpack25519(point);
    let mut a = FE_ONE;
    let mut b = x;
    let mut c = FE_ZERO;
    let mut d = FE_ONE;

    for i in (0..=254).rev() {
        let r = i64::from((z[i >> 3] >> (i & 7)) & 1);
        sel25519(&mut a, &mut b, r);
        sel25519(&mut c, &mut d, r);
        let e = fe_add(&a, &c);
        a = fe_sub(&a, &c);
        c = fe_add(&b, &d);
        b = fe_sub(&b, &d);
        d = fe_sq(&e);
        let f = fe_sq(&a);
        a = fe_mul(&c, &a);
        c = fe_mul(&b, &e);
        let e2 = fe_add(&a, &c);
        a = fe_sub(&a, &c);
        b = fe_sq(&a);
        c = fe_sub(&d, &f);
        a = fe_mul(&c, &FE_121665);
        a = fe_add(&a, &d);
        c = fe_mul(&c, &a);
        a = fe_mul(&d, &f);
        d = fe_mul(&b, &x);
        b = fe_sq(&e2);
        sel25519(&mut a, &mut b, r);
        sel25519(&mut c, &mut d, r);
    }

    let inv = fe_inv(&c);
    let res = fe_mul(&a, &inv);
    pack25519(&res)
}

fn derive_wrap_key(
    shared: &[u8; 32],
    sender_pub: &[u8; 32],
    recipient_pub: &[u8; 32],
    party_id: &str,
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"claake-party-keywrap-v1:");
    hasher.update(party_id.as_bytes());
    hasher.update(b":");
    hasher.update(sender_pub);
    hasher.update(recipient_pub);
    hasher.update(shared);
    hasher.finalize().into()
}

fn aead_aad(party_id: &str, epoch: u32) -> Vec<u8> {
    format!("claake-party-frame-v1:{party_id}:{epoch}").into_bytes()
}

fn aes_encrypt(key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Result<([u8; 12], Vec<u8>), PartyError> {
    let rng = SystemRandom::new();
    let mut nonce_bytes = [0u8; 12];
    rng.fill(&mut nonce_bytes)
        .map_err(|_| PartyError::Crypto("failed to generate nonce".into()))?;
    let unbound = UnboundKey::new(&AES_256_GCM, key)
        .map_err(|_| PartyError::Crypto("invalid aes key".into()))?;
    let less_safe = LessSafeKey::new(unbound);
    let mut in_out = plaintext.to_vec();
    less_safe
        .seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce_bytes), Aad::from(aad), &mut in_out)
        .map_err(|_| PartyError::Crypto("encryption failed".into()))?;
    Ok((nonce_bytes, in_out))
}

fn aes_decrypt(key: &[u8; 32], aad: &[u8], nonce_bytes: &[u8; 12], ciphertext: &[u8]) -> Result<Vec<u8>, PartyError> {
    let unbound = UnboundKey::new(&AES_256_GCM, key)
        .map_err(|_| PartyError::Crypto("invalid aes key".into()))?;
    let less_safe = LessSafeKey::new(unbound);
    let mut in_out = ciphertext.to_vec();
    let plain = less_safe
        .open_in_place(Nonce::assume_unique_for_key(*nonce_bytes), Aad::from(aad), &mut in_out)
        .map_err(|_| PartyError::Crypto("decryption failed".into()))?;
    Ok(plain.to_vec())
}

pub struct IdentityKeyPair {
    secret: [u8; 32],
    public: [u8; 32],
}

impl IdentityKeyPair {
    pub fn generate() -> Result<Self, PartyError> {
        let rng = SystemRandom::new();
        let mut secret = [0u8; 32];
        rng.fill(&mut secret)
            .map_err(|_| PartyError::Crypto("failed to generate identity key".into()))?;
        let public = x25519(&secret, &X25519_BASEPOINT);
        Ok(Self { secret, public })
    }

    pub fn public_key_b64(&self) -> String {
        B64.encode(self.public)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedGroupKey {
    pub sender_public_b64: String,
    pub nonce_b64: String,
    pub ciphertext_b64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedFrame {
    pub key_epoch: u32,
    pub nonce_b64: String,
    pub ciphertext_b64: String,
}

pub struct GroupCipher {
    epoch: u32,
    key: [u8; 32],
}

impl GroupCipher {
    pub fn generate(epoch: u32) -> Result<Self, PartyError> {
        let rng = SystemRandom::new();
        let mut key = [0u8; 32];
        rng.fill(&mut key)
            .map_err(|_| PartyError::Crypto("failed to generate group key".into()))?;
        Ok(Self { epoch, key })
    }

    pub fn epoch(&self) -> u32 {
        self.epoch
    }

    pub fn seal_for_member(
        &self,
        host_identity: &IdentityKeyPair,
        member_public_b64: &str,
        party_id: &str,
    ) -> Result<SealedGroupKey, PartyError> {
        let recipient_vec = B64
            .decode(member_public_b64.as_bytes())
            .map_err(|_| PartyError::Crypto("invalid recipient public key base64".into()))?;
        let recipient_pub: [u8; 32] = recipient_vec
            .try_into()
            .map_err(|_| PartyError::Crypto("recipient public key must be 32 bytes".into()))?;
        let shared = x25519(&host_identity.secret, &recipient_pub);
        if shared.iter().all(|&b| b == 0) {
            return Err(PartyError::Crypto("low-order public key rejected".into()));
        }
        let wrap_key = derive_wrap_key(&shared, &host_identity.public, &recipient_pub, party_id);
        let aad = aead_aad(party_id, self.epoch);
        let (nonce, ct) = aes_encrypt(&wrap_key, &aad, &self.key)?;
        Ok(SealedGroupKey {
            sender_public_b64: host_identity.public_key_b64(),
            nonce_b64: B64.encode(nonce),
            ciphertext_b64: B64.encode(ct),
        })
    }

    pub fn unseal_from_host(
        member_identity: &IdentityKeyPair,
        sealed: &SealedGroupKey,
        party_id: &str,
        epoch: u32,
    ) -> Result<Self, PartyError> {
        let sender_vec = B64
            .decode(sealed.sender_public_b64.as_bytes())
            .map_err(|_| PartyError::Crypto("invalid sender public key".into()))?;
        let sender_pub: [u8; 32] = sender_vec
            .try_into()
            .map_err(|_| PartyError::Crypto("sender public key must be 32 bytes".into()))?;
        let nonce_vec = B64
            .decode(sealed.nonce_b64.as_bytes())
            .map_err(|_| PartyError::Crypto("invalid nonce".into()))?;
        let nonce: [u8; 12] = nonce_vec
            .try_into()
            .map_err(|_| PartyError::Crypto("nonce must be 12 bytes".into()))?;
        let ct = B64
            .decode(sealed.ciphertext_b64.as_bytes())
            .map_err(|_| PartyError::Crypto("invalid ciphertext".into()))?;

        let shared = x25519(&member_identity.secret, &sender_pub);
        if shared.iter().all(|&b| b == 0) {
            return Err(PartyError::Crypto("low-order public key rejected".into()));
        }
        let wrap_key = derive_wrap_key(&shared, &sender_pub, &member_identity.public, party_id);
        let aad = aead_aad(party_id, epoch);
        let key_vec = aes_decrypt(&wrap_key, &aad, &nonce, &ct)?;
        let key: [u8; 32] = key_vec
            .try_into()
            .map_err(|_| PartyError::Crypto("unsealed key must be 32 bytes".into()))?;
        Ok(Self { epoch, key })
    }

    pub fn encrypt(&self, party_id: &str, plaintext: &[u8]) -> Result<EncryptedFrame, PartyError> {
        let aad = aead_aad(party_id, self.epoch);
        let (nonce, ct) = aes_encrypt(&self.key, &aad, plaintext)?;
        Ok(EncryptedFrame {
            key_epoch: self.epoch,
            nonce_b64: B64.encode(nonce),
            ciphertext_b64: B64.encode(ct),
        })
    }

    pub fn decrypt(&self, party_id: &str, frame: &EncryptedFrame) -> Result<Vec<u8>, PartyError> {
        if frame.key_epoch != self.epoch {
            return Err(PartyError::Crypto("key epoch mismatch".into()));
        }
        let nonce_vec = B64
            .decode(frame.nonce_b64.as_bytes())
            .map_err(|_| PartyError::Crypto("invalid nonce".into()))?;
        let nonce: [u8; 12] = nonce_vec
            .try_into()
            .map_err(|_| PartyError::Crypto("nonce must be 12 bytes".into()))?;
        let ct = B64
            .decode(frame.ciphertext_b64.as_bytes())
            .map_err(|_| PartyError::Crypto("invalid ciphertext".into()))?;
        let aad = aead_aad(party_id, self.epoch);
        aes_decrypt(&self.key, &aad, &nonce, &ct)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::agreement;

    #[test]
    fn x25519_matches_rfc7748_and_ring() {
        // RFC 7748 Section 6.1 test vector
        let alice_sk: [u8; 32] = [
            0x77, 0x07, 0x6d, 0x0a, 0x73, 0x18, 0xa5, 0x7d, 0x3c, 0x16, 0xc1, 0x72, 0x51, 0xb2,
            0x66, 0x45, 0xdf, 0x4c, 0x2f, 0x87, 0xeb, 0xc0, 0x99, 0x2a, 0xb1, 0x77, 0xfb, 0xa5,
            0x1d, 0xb9, 0x2c, 0x2a,
        ];
        let expected_alice_pk: [u8; 32] = [
            0x85, 0x20, 0xf0, 0x09, 0x89, 0x30, 0xa7, 0x54, 0x74, 0x8b, 0x7d, 0xdc, 0xb4, 0x3e,
            0xf7, 0x5a, 0x0d, 0xbf, 0x3a, 0x0d, 0x26, 0x38, 0x1a, 0xf4, 0xeb, 0xa4, 0xa9, 0x8e,
            0xaa, 0x9b, 0x4e, 0x6a,
        ];
        assert_eq!(x25519(&alice_sk, &X25519_BASEPOINT), expected_alice_pk);

        // Cross-check with ring::agreement::X25519
        let rng = SystemRandom::new();
        let ring_eph = agreement::EphemeralPrivateKey::generate(&agreement::X25519, &rng).unwrap();
        let ring_pub: [u8; 32] = ring_eph.compute_public_key().unwrap().as_ref().try_into().unwrap();
        let ours = IdentityKeyPair::generate().unwrap();
        let shared_ours = x25519(&ours.secret, &ring_pub);
        let shared_ring: [u8; 32] = agreement::agree_ephemeral(
            ring_eph,
            &agreement::UnparsedPublicKey::new(&agreement::X25519, &ours.public),
            |s| s.try_into().unwrap(),
        )
        .unwrap();
        assert_eq!(shared_ours, shared_ring);
    }
}
