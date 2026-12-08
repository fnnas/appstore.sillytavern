import base64
from datetime import datetime, timedelta, timezone
import io
import json
import tarfile
import unittest

from cryptography import x509
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from scripts.sign_fpk import checksums_json, sign_archive, signing_metadata, verify_fpk


def archive(files):
    result = io.BytesIO()
    with tarfile.open(fileobj=result, mode="w:gz") as package:
        for name, data in files.items():
            member = tarfile.TarInfo(name)
            member.size = len(data)
            member.mode = 0o755 if name == "cmd/main" else 0o644
            package.addfile(member, io.BytesIO(data))
    return result.getvalue()


class FpkSigningTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.now = datetime(2026, 12, 3, tzinfo=timezone.utc)
        cls.key_pem, cls.certificate = cls.credentials("fnOS", cls.now)
        cls.cert_pem = cls.certificate.public_bytes(serialization.Encoding.PEM)
        cls.files = {"manifest": b'appname="golden"\n', "cmd/main": b"#!/bin/sh\nexit 0\n"}

    @staticmethod
    def credentials(platform, now):
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        key_pem = key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
        subject = x509.Name([x509.NameAttribute(NameOID.ORGANIZATION_NAME, platform)])
        return key_pem, (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(subject)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(days=1))
            .not_valid_after(now + timedelta(days=1))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.KeyUsage(True, False, False, False, False, False, False, False, False), critical=True)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.CODE_SIGNING]), critical=False)
            .sign(key, hashes.SHA256())
        )

    def test_golden_checksum_and_signing_input(self):
        metadata = signing_metadata(self.files, self.key_pem, self.cert_pem, now=self.now)
        self.assertEqual(set(metadata), {
            "META-INF/checksums.json", "META-INF/developer.crt", "META-INF/signature.json"
        })
        checksums = metadata["META-INF/checksums.json"]
        self.assertEqual(checksums,
            b'{"version":1,"hash":"sha256","files":['
            b'{"path":"cmd/main","sha256":"306c6ca7407560340797866e077e053627ad409277d1b9da58106fce4cf717cb"},'
            b'{"path":"manifest","sha256":"c9c1ef6ac201375d24e462a6b9e34c402eaa35d7dc8d4d457390df031309b5f6"}]}'
        )
        signature = json.loads(metadata["META-INF/signature.json"])
        self.assertEqual((signature["version"], signature["algorithm"]), (1, "RSA-SHA256"))
        fingerprint = self.certificate.fingerprint(hashes.SHA256()).hex()
        self.assertEqual(signature["certificate_sha256"], fingerprint)
        prefix = b"FNPACK-SIGNATURE-V1\n" + fingerprint.encode("ascii") + b"\n"
        value = base64.b64decode(signature["signature"], validate=True)
        public_key = self.certificate.public_key()
        public_key.verify(value, prefix + checksums, padding.PKCS1v15(), hashes.SHA256())
        with self.assertRaises(InvalidSignature):
            modified = checksums_json({**self.files, "manifest": b"modified"})
            public_key.verify(value, prefix + modified, padding.PKCS1v15(), hashes.SHA256())

    def test_rejects_mixed_pem_and_mismatched_key(self):
        with self.assertRaisesRegex(ValueError, "only developer and CA certificates"):
            signing_metadata(self.files, self.key_pem, self.cert_pem + self.key_pem, now=self.now)
        other_key = rsa.generate_private_key(public_exponent=65537, key_size=2048).private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
        with self.assertRaisesRegex(ValueError, "certificate must match the RSA private key"):
            signing_metadata(self.files, other_key, self.cert_pem, now=self.now)

    def test_certificate_policy_warnings_allow_signing(self):
        valid = signing_metadata(self.files, self.key_pem, self.cert_pem, now=self.now)
        with self.assertLogs("scripts.sign_fpk", level="WARNING") as warnings:
            signed = signing_metadata(
                self.files, self.key_pem, self.cert_pem, platform="FygoOS", now=self.now + timedelta(days=2)
            )
        self.assertIn("validity period", warnings.output[0])
        self.assertIn("expected FygoOS", warnings.output[1])
        self.assertEqual(signed, valid)

        key = serialization.load_pem_private_key(self.key_pem, password=None)
        certificate_without_usage = (
            x509.CertificateBuilder()
            .subject_name(self.certificate.subject)
            .issuer_name(self.certificate.subject)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(self.now - timedelta(days=1))
            .not_valid_after(self.now + timedelta(days=1))
            .sign(key, hashes.SHA256())
            .public_bytes(serialization.Encoding.PEM)
        )
        with self.assertLogs("scripts.sign_fpk", level="WARNING") as warnings:
            signed = signing_metadata(self.files, self.key_pem, certificate_without_usage, now=self.now)
        self.assertIn("code signing usage", warnings.output[0])
        self.assertIn("META-INF/signature.json", signed)

    def test_rejects_ambiguous_payload_paths(self):
        for name in ("../outside", "/absolute", "C:/absolute", "config\\file", "e\u0301", "META-INF/existing"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                checksums_json({name: b"value"})

    def test_verify_packed_signature_and_payload(self):
        signed = self.files | signing_metadata(self.files, self.key_pem, self.cert_pem, now=self.now)
        verify_fpk(io.BytesIO(archive(signed)), self.cert_pem)

        signature = json.loads(signed["META-INF/signature.json"])
        raw = base64.b64decode(signature["signature"])
        signature["signature"] = base64.b64encode(bytes([raw[0] ^ 1]) + raw[1:]).decode("ascii")
        for files, error in (
            (signed | {"manifest": b"modified"}, "payload does not match the signed checksums"),
            (signed | {"extra": b"unsigned"}, "payload does not match the signed checksums"),
            (self.files, "missing signing metadata"),
            (signed | {"META-INF/signature.json": json.dumps(signature).encode()}, "Invalid FPK signature"),
        ):
            with self.subTest(error=error), self.assertRaisesRegex(ValueError, error):
                verify_fpk(io.BytesIO(archive(files)), self.cert_pem)

        with self.assertRaisesRegex(ValueError, "differs from the configured certificate"):
            verify_fpk(io.BytesIO(archive(signed)), self.cert_pem + b"\n")
        with self.assertRaises(EOFError):
            verify_fpk(io.BytesIO(archive(signed)[:-8]), self.cert_pem)

    def test_both_platforms_sign_the_same_archive_and_keep_script_modes(self):
        files = self.files | {"app.tgz": b"nested application archive"}
        unsigned = archive(files)
        certificates = []
        for platform in ("fnOS", "FygoOS"):
            with self.subTest(platform=platform):
                key, certificate = self.credentials(platform, datetime.now(timezone.utc))
                cert_pem = certificate.public_bytes(serialization.Encoding.PEM)
                signed = sign_archive(io.BytesIO(unsigned), key, cert_pem, platform)
                verify_fpk(io.BytesIO(signed), cert_pem)
                with tarfile.open(fileobj=io.BytesIO(signed), mode="r:gz") as package:
                    for name, expected in files.items():
                        with package.extractfile(name) as contents:
                            self.assertEqual(contents.read(), expected)
                    self.assertEqual(package.getmember("cmd/main").mode, 0o755)
                    self.assertEqual(package.getmember("manifest").mode, 0o644)
                with self.assertRaisesRegex(ValueError, "Invalid signed payload path"):
                    sign_archive(io.BytesIO(signed), key, cert_pem, platform)
                certificates.append((cert_pem, signed))
        with self.assertRaisesRegex(ValueError, "differs from the configured certificate"):
            verify_fpk(io.BytesIO(certificates[0][1]), certificates[1][0])
