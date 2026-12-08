"""Sign and verify an existing FPK using fnpack-compatible metadata."""
import argparse
import base64
from datetime import datetime, timezone
import gzip
import hashlib
import io
import json
import logging
import os
from pathlib import Path
import re
import tarfile
import tempfile
import unicodedata

from cryptography import x509
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

METADATA_LIMIT = 10 * 1024 * 1024
CHECKSUMS_PATH = "META-INF/checksums.json"
CERTIFICATE_PATH = "META-INF/developer.crt"
SIGNATURE_PATH = "META-INF/signature.json"
PLATFORM_SUFFIX = {"fnOS": "fnos", "FygoOS": "fygo"}
logger = logging.getLogger(__name__)
CERTIFICATE_CHAIN = re.compile(
    rb"(?:\s*-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----)+\s*"
)


def compact_json(data):
    # Match Go encoding/json's escaping as well as its compact layout.
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    for char in "<>&\u2028\u2029":
        text = text.replace(char, f"\\u{ord(char):04x}")
    return text.encode("utf-8")


def validate_payload_path(name):
    parts = name.split("/")
    if (any(part in ("", ".", "..") for part in parts) or parts[0] == "META-INF"
            or "\\" in name or "\0" in name or re.match(r"^[A-Za-z]:", name)
            or not unicodedata.is_normalized("NFC", name)):
        raise ValueError(f"Invalid signed payload path: {name!r}")


def manifest_json(digests):
    entries = []
    for name in sorted(digests, key=lambda name: name.encode("utf-8")):
        validate_payload_path(name)
        entries.append({"path": name, "sha256": digests[name]})
    return compact_json({"version": 1, "hash": "sha256", "files": entries})


def checksums_json(files):
    return manifest_json({name: hashlib.sha256(data).hexdigest() for name, data in files.items()})


def signing_input(fingerprint, checksums):
    return f"FNPACK-SIGNATURE-V1\n{fingerprint}\n".encode("ascii") + checksums


def signature_json(checksums, key, certificate):
    fingerprint = certificate.fingerprint(hashes.SHA256()).hex()
    signature = key.sign(signing_input(fingerprint, checksums), padding.PKCS1v15(), hashes.SHA256())
    return compact_json({
        "version": 1,
        "algorithm": "RSA-SHA256",
        "certificate_sha256": fingerprint,
        "signature": base64.b64encode(signature).decode("ascii"),
    })


def read_signing_certificate(certificate_pem):
    # The entire certificate input is embedded. Accept certificate blocks only.
    if len(certificate_pem) > METADATA_LIMIT or not CERTIFICATE_CHAIN.fullmatch(certificate_pem):
        raise ValueError("Expected a PEM file containing only developer and CA certificates")
    return x509.load_pem_x509_certificates(certificate_pem)[0]


def signing_metadata(files, key_pem, certificate_pem, platform="fnOS", now=None):
    if platform not in PLATFORM_SUFFIX:
        raise ValueError("Signing platform must be fnOS or FygoOS")
    leaf = read_signing_certificate(certificate_pem)
    key = serialization.load_pem_private_key(key_pem, password=None)
    public_key = leaf.public_key()
    if not isinstance(key, rsa.RSAPrivateKey):
        raise ValueError("Developer private key must be RSA")
    if not isinstance(public_key, rsa.RSAPublicKey) or key.public_key().public_numbers() != public_key.public_numbers():
        raise ValueError("Developer certificate must match the RSA private key")
    if key.key_size < 2048:
        logger.warning("Developer certificate RSA key has fewer than 2048 bits")

    instant = now if now is not None else datetime.now(timezone.utc)
    if not leaf.not_valid_before_utc <= instant <= leaf.not_valid_after_utc:
        logger.warning("Developer certificate is outside its validity period")

    try:
        if leaf.extensions.get_extension_for_class(x509.BasicConstraints).value.ca:
            logger.warning("The first certificate in the PEM is a CA certificate")
    except x509.ExtensionNotFound:
        pass
    try:
        usage = leaf.extensions.get_extension_for_class(x509.KeyUsage).value
        extended_usage = leaf.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value
        allows_code_signing = usage.digital_signature and ExtendedKeyUsageOID.CODE_SIGNING in extended_usage
    except x509.ExtensionNotFound:
        allows_code_signing = False
    if not allows_code_signing:
        logger.warning("Developer certificate lacks digital signature or code signing usage")
    organizations = leaf.subject.get_attributes_for_oid(NameOID.ORGANIZATION_NAME)
    if [organization.value for organization in organizations] != [platform]:
        logger.warning("Developer certificate subject organization differs from the expected %s", platform)

    checksums = checksums_json(files)
    if len(checksums) > METADATA_LIMIT:
        raise ValueError("FPK checksum metadata exceeds its size limit")
    return {
        CHECKSUMS_PATH: checksums,
        CERTIFICATE_PATH: certificate_pem,
        SIGNATURE_PATH: signature_json(checksums, key, leaf),
    }


def verify_fpk(stream, expected_certificate_pem):
    """Verify the serialized archive against the developer certificate used for this build."""
    metadata_paths = {CHECKSUMS_PATH, CERTIFICATE_PATH, SIGNATURE_PATH}
    metadata = {}
    digests = {}
    seen = set()
    with gzip.GzipFile(fileobj=stream, mode="rb") as compressed:
        with tarfile.open(fileobj=compressed, mode="r:") as package:
            for member in package:
                name = member.name
                if name in seen:
                    raise ValueError(f"Duplicate FPK entry: {name!r}")
                seen.add(name)
                if name == "META-INF" and member.isdir():
                    continue
                if name not in metadata_paths:
                    validate_payload_path(name)
                    if member.isdir():
                        continue
                if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE):
                    raise ValueError(f"Unsupported FPK entry: {name!r}")
                with package.extractfile(member) as contents:
                    if name in metadata_paths:
                        if member.size > METADATA_LIMIT:
                            raise ValueError("FPK signing metadata exceeds its size limit")
                        metadata[name] = contents.read()
                    else:
                        digest = hashlib.sha256()
                        for chunk in iter(lambda: contents.read(65536), b""):
                            digest.update(chunk)
                        digests[name] = digest.hexdigest()
        # Reading to EOF checks the gzip footer and any bytes after the tar terminator.
        for chunk in iter(lambda: compressed.read(65536), b""):
            if chunk.strip(b"\0"):
                raise ValueError("Unexpected data after the FPK archive")

    if metadata.keys() != metadata_paths:
        raise ValueError("FPK is missing signing metadata")
    if metadata[CERTIFICATE_PATH] != expected_certificate_pem:
        raise ValueError("FPK developer certificate differs from the configured certificate")
    checksums = metadata[CHECKSUMS_PATH]
    if checksums != manifest_json(digests):
        raise ValueError("FPK payload does not match the signed checksums")

    leaf = read_signing_certificate(expected_certificate_pem)
    public_key = leaf.public_key()
    fingerprint = leaf.fingerprint(hashes.SHA256()).hex()
    signature = json.loads(metadata[SIGNATURE_PATH])
    if (not isinstance(public_key, rsa.RSAPublicKey) or not isinstance(signature, dict)
            or signature.get("version") != 1 or signature.get("algorithm") != "RSA-SHA256"
            or signature.get("certificate_sha256") != fingerprint
            or not isinstance(signature.get("signature"), str)):
        raise ValueError("Invalid FPK signature metadata")
    try:
        signed = base64.b64decode(signature["signature"], validate=True)
        public_key.verify(signed, signing_input(fingerprint, checksums), padding.PKCS1v15(), hashes.SHA256())
    except (ValueError, InvalidSignature):
        raise ValueError("Invalid FPK signature") from None


def sign_archive(stream, key_pem, certificate_pem, platform):
    """Keep the unsigned manifest, app archive and lifecycle script modes intact."""
    result = io.BytesIO()
    files = {}
    seen = set()
    with tarfile.open(fileobj=stream, mode="r:gz") as source:
        with gzip.GzipFile(fileobj=result, mode="wb", mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode="w", format=tarfile.USTAR_FORMAT) as signed:
                for member in source:
                    name = member.name
                    validate_payload_path(name)
                    if name in seen:
                        raise ValueError(f"Duplicate FPK entry: {name!r}")
                    seen.add(name)
                    if member.isdir():
                        signed.addfile(member)
                    elif member.type in (tarfile.REGTYPE, tarfile.AREGTYPE):
                        with source.extractfile(member) as contents:
                            files[name] = contents.read()
                        signed.addfile(member, io.BytesIO(files[name]))
                    else:
                        raise ValueError(f"Unsupported FPK entry: {name!r}")
                for name, data in signing_metadata(files, key_pem, certificate_pem, platform).items():
                    info = tarfile.TarInfo(name)
                    info.mode, info.size = 0o644, len(data)
                    signed.addfile(info, io.BytesIO(data))
    result.seek(0)
    verify_fpk(result, certificate_pem)
    return result.getvalue()


def write_atomic(target, data):
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix=f".{target.name}.", delete=False) as file:
        temporary = Path(file.name)
    try:
        temporary.write_bytes(data)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=PLATFORM_SUFFIX)
    parser.add_argument("package", type=Path, help="unsigned .all.fpk from scripts/build.sh")
    args = parser.parse_args()
    if not args.package.name.endswith(".all.fpk"):
        parser.error("Expected an unsigned .all.fpk")
    prefix = "FYGO_" if args.platform == "FygoOS" else ""
    key_name = f"{prefix}FPK_SIGNING_KEY"
    certificate_name = f"{prefix}FPK_SIGNING_CERT"
    key = os.environ.pop(key_name, "")
    certificate = os.environ.pop(certificate_name, "")
    if not key.strip() or not certificate.strip():
        parser.error(f"Configure {key_name} and {certificate_name} for {args.platform}")

    target = args.package.with_suffix(f".{PLATFORM_SUFFIX[args.platform]}.fpk")
    try:
        with args.package.open("rb") as stream:
            data = sign_archive(stream, key.encode("utf-8"), certificate.encode("utf-8"), args.platform)
        write_atomic(target, data)
        write_atomic(target.with_suffix(".fpk.sha256"),
                     f"{hashlib.sha256(data).hexdigest()}  {target.name}\n".encode("ascii"))
    except (OSError, EOFError, tarfile.TarError, TypeError, ValueError) as error:
        parser.error(str(error))
    print(target)


if __name__ == "__main__":
    logging.basicConfig(format="%(levelname)s: %(message)s")
    main()
