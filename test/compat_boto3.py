"""S3 compatibility checks against a running Spool, using the real AWS SDK for Python (boto3).

Usage: python3 test/compat_boto3.py http://localhost:9000 <access-key> <secret-key>
"""
import hashlib
import os
import sys
import time
import urllib.request

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

endpoint, ak, sk = sys.argv[1:4]
s3 = boto3.client(
    "s3", endpoint_url=endpoint, aws_access_key_id=ak, aws_secret_access_key=sk, region_name="us-east-1",
    config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1}),
)
results = []


def check(name):
    def wrap(fn):
        t = time.time()
        try:
            fn()
            results.append((name, True, ""))
            print(f"  PASS  {name}  ({(time.time() - t) * 1000:.0f} ms)")
        except Exception as e:  # noqa: BLE001
            results.append((name, False, repr(e)))
            print(f"  FAIL  {name}: {e!r}")
        return fn
    return wrap


B = f"spool-test-{int(time.time())}"
PUB = B + "-public"


@check("create private and public buckets")
def _():
    s3.create_bucket(Bucket=B)
    s3.create_bucket(Bucket=PUB, ACL="public-read")
    names = [b["Name"] for b in s3.list_buckets()["Buckets"]]
    assert B in names and PUB in names, names


@check("duplicate bucket is rejected with BucketAlreadyOwnedByYou")
def _():
    try:
        s3.create_bucket(Bucket=B)
        raise AssertionError("expected error")
    except ClientError as e:
        assert e.response["Error"]["Code"] == "BucketAlreadyOwnedByYou", e.response


@check("put/get small object with metadata")
def _():
    s3.put_object(Bucket=B, Key="hello.txt", Body=b"hello TapeRelay", ContentType="text/plain", Metadata={"owner": "spool"})
    r = s3.get_object(Bucket=B, Key="hello.txt")
    assert r["Body"].read() == b"hello TapeRelay"
    assert r["ContentType"] == "text/plain"
    assert r["Metadata"] == {"owner": "spool"}, r["Metadata"]
    assert r["ETag"] == '"' + hashlib.md5(b"hello TapeRelay").hexdigest() + '"'


@check("empty object")
def _():
    s3.put_object(Bucket=B, Key="empty", Body=b"")
    r = s3.get_object(Bucket=B, Key="empty")
    assert r["Body"].read() == b"" and r["ContentLength"] == 0


@check("3 MiB object across chunk/segment boundaries, private (encrypted) and public")
def _():
    data = os.urandom(3 * 1024 * 1024 + 12345)
    for bucket in (B, PUB):
        s3.put_object(Bucket=bucket, Key="big/blob.bin", Body=data)
        got = s3.get_object(Bucket=bucket, Key="big/blob.bin")["Body"].read()
        assert got == data, bucket


@check("byte ranges (first, middle across segments, suffix)")
def _():
    data = os.urandom(2 * 1024 * 1024 + 77)
    s3.put_object(Bucket=B, Key="range.bin", Body=data)
    for rng, exp in [("bytes=0-9", data[:10]), ("bytes=1048550-1048600", data[1048550:1048601]),
                     ("bytes=-100", data[-100:]), (f"bytes={len(data) - 5}-", data[-5:])]:
        r = s3.get_object(Bucket=B, Key="range.bin", Range=rng)
        assert r["Body"].read() == exp, rng
        assert r["ResponseMetadata"]["HTTPStatusCode"] == 206


@check("invalid range returns 416")
def _():
    try:
        s3.get_object(Bucket=B, Key="hello.txt", Range="bytes=999-1000")
        raise AssertionError("expected 416")
    except ClientError as e:
        assert e.response["ResponseMetadata"]["HTTPStatusCode"] == 416


@check("head object and missing key")
def _():
    h = s3.head_object(Bucket=B, Key="hello.txt")
    assert h["ContentLength"] == 15
    try:
        s3.head_object(Bucket=B, Key="nope")
        raise AssertionError("expected 404")
    except ClientError as e:
        assert e.response["ResponseMetadata"]["HTTPStatusCode"] == 404


@check("list v2 with prefix, delimiter and pagination")
def _():
    for i in range(7):
        s3.put_object(Bucket=B, Key=f"dir/a/{i}.txt", Body=b"x")
    s3.put_object(Bucket=B, Key="dir/b/x.txt", Body=b"x")
    s3.put_object(Bucket=B, Key="dir/top.txt", Body=b"x")
    r = s3.list_objects_v2(Bucket=B, Prefix="dir/", Delimiter="/")
    assert [p["Prefix"] for p in r["CommonPrefixes"]] == ["dir/a/", "dir/b/"], r
    assert [o["Key"] for o in r["Contents"]] == ["dir/top.txt"]
    keys, token = [], None
    while True:
        kw = {"Bucket": B, "Prefix": "dir/a/", "MaxKeys": 3}
        if token:
            kw["ContinuationToken"] = token
        page = s3.list_objects_v2(**kw)
        keys += [o["Key"] for o in page.get("Contents", [])]
        if not page["IsTruncated"]:
            break
        token = page["NextContinuationToken"]
    assert keys == [f"dir/a/{i}.txt" for i in range(7)], keys


@check("list v1 (marker pagination) via paginator")
def _():
    keys = []
    for page in s3.get_paginator("list_objects").paginate(Bucket=B, Prefix="dir/", PaginationConfig={"PageSize": 2}):
        keys += [o["Key"] for o in page.get("Contents", [])]
    assert len(keys) == 9, keys


@check("unicode and special-character keys")
def _():
    for k in ["sp ace/ü ñ 日本.txt", "plus+sign&amp=?.txt", "a/b/c/~tilde!*'().txt"]:
        s3.put_object(Bucket=B, Key=k, Body=k.encode())
        assert s3.get_object(Bucket=B, Key=k)["Body"].read() == k.encode(), k
    keys = [o["Key"] for o in s3.list_objects_v2(Bucket=B, Prefix="sp ace/")["Contents"]]
    assert keys == ["sp ace/ü ñ 日本.txt"], keys


@check("copy object (zero-copy) and metadata replace")
def _():
    s3.copy_object(Bucket=B, Key="copy.txt", CopySource={"Bucket": B, "Key": "hello.txt"})
    assert s3.get_object(Bucket=B, Key="copy.txt")["Body"].read() == b"hello TapeRelay"
    s3.copy_object(Bucket=B, Key="copy.txt", CopySource={"Bucket": B, "Key": "copy.txt"},
                   MetadataDirective="REPLACE", Metadata={"v": "2"}, ContentType="text/x-spool")
    h = s3.head_object(Bucket=B, Key="copy.txt")
    assert h["Metadata"] == {"v": "2"} and h["ContentType"] == "text/x-spool", h


@check("copy across private -> public bucket (re-encode)")
def _():
    s3.copy_object(Bucket=PUB, Key="from-private.txt", CopySource={"Bucket": B, "Key": "hello.txt"})
    assert s3.get_object(Bucket=PUB, Key="from-private.txt")["Body"].read() == b"hello TapeRelay"


@check("safe delete: deleting one of two identical files keeps the other readable")
def _():
    data = os.urandom(2 * 1024 * 1024)
    s3.put_object(Bucket=PUB, Key="twin-a", Body=data)
    s3.put_object(Bucket=PUB, Key="twin-b", Body=data)  # identical chunks are stored once
    s3.delete_object(Bucket=PUB, Key="twin-a")
    time.sleep(0.3)
    assert s3.get_object(Bucket=PUB, Key="twin-b")["Body"].read() == data


@check("multipart upload (3 parts, 5 MiB + 5 MiB + 1 MiB)")
def _():
    parts_data = [os.urandom(5 * 1024 * 1024), os.urandom(5 * 1024 * 1024), os.urandom(1024 * 1024 + 3)]
    up = s3.create_multipart_upload(Bucket=B, Key="multi.bin", ContentType="application/x-test")
    parts = []
    for i, d in enumerate(parts_data, 1):
        r = s3.upload_part(Bucket=B, Key="multi.bin", UploadId=up["UploadId"], PartNumber=i, Body=d)
        parts.append({"PartNumber": i, "ETag": r["ETag"]})
    listed = s3.list_parts(Bucket=B, Key="multi.bin", UploadId=up["UploadId"])
    assert len(listed["Parts"]) == 3
    r = s3.complete_multipart_upload(Bucket=B, Key="multi.bin", UploadId=up["UploadId"], MultipartUpload={"Parts": parts})
    assert r["ETag"].endswith('-3"'), r["ETag"]
    got = s3.get_object(Bucket=B, Key="multi.bin")
    assert got["Body"].read() == b"".join(parts_data)
    assert got["ContentType"] == "application/x-test"


@check("abort multipart")
def _():
    up = s3.create_multipart_upload(Bucket=B, Key="aborted.bin")
    s3.upload_part(Bucket=B, Key="aborted.bin", UploadId=up["UploadId"], PartNumber=1, Body=b"x" * 100)
    s3.abort_multipart_upload(Bucket=B, Key="aborted.bin", UploadId=up["UploadId"])
    try:
        s3.list_parts(Bucket=B, Key="aborted.bin", UploadId=up["UploadId"])
        raise AssertionError("expected NoSuchUpload")
    except ClientError as e:
        assert e.response["Error"]["Code"] == "NoSuchUpload"


@check("high-level upload_file / download_file (managed transfer, 20 MiB)")
def _():
    src, dst = "/tmp/spool-src.bin", "/tmp/spool-dst.bin"
    with open(src, "wb") as f:
        f.write(os.urandom(20 * 1024 * 1024))
    s3.upload_file(src, B, "managed/file.bin")
    s3.download_file(B, "managed/file.bin", dst)
    assert open(src, "rb").read() == open(dst, "rb").read()


@check("presigned GET and PUT URLs")
def _():
    url = s3.generate_presigned_url("get_object", Params={"Bucket": B, "Key": "hello.txt"}, ExpiresIn=300)
    assert urllib.request.urlopen(url).read() == b"hello TapeRelay"
    put_url = s3.generate_presigned_url("put_object", Params={"Bucket": B, "Key": "presigned.txt"}, ExpiresIn=300)
    import http.client
    from urllib.parse import urlsplit
    u = urlsplit(put_url)
    conn = http.client.HTTPConnection(u.netloc)
    conn.request("PUT", u.path + "?" + u.query, body=b"via presign")  # no Content-Type, like `curl -T`
    resp = conn.getresponse()
    assert resp.status == 200, (resp.status, resp.read())
    assert s3.get_object(Bucket=B, Key="presigned.txt")["Body"].read() == b"via presign"


@check("wrong secret is rejected")
def _():
    bad = boto3.client("s3", endpoint_url=endpoint, aws_access_key_id=ak, aws_secret_access_key="wrong",
                       region_name="us-east-1", config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1}))
    try:
        bad.list_buckets()
        raise AssertionError("expected auth failure")
    except ClientError as e:
        assert e.response["Error"]["Code"] == "SignatureDoesNotMatch", e.response


@check("delete objects (batch) and delete bucket")
def _():
    keys = [o["Key"] for o in s3.list_objects_v2(Bucket=PUB).get("Contents", [])]
    s3.delete_objects(Bucket=PUB, Delete={"Objects": [{"Key": k} for k in keys]})
    assert s3.list_objects_v2(Bucket=PUB)["KeyCount"] == 0
    s3.delete_bucket(Bucket=PUB)
    try:
        s3.delete_bucket(Bucket=B)
        raise AssertionError("expected BucketNotEmpty")
    except ClientError as e:
        assert e.response["Error"]["Code"] == "BucketNotEmpty"


passed = sum(1 for r in results if r[1])
print(f"\n{passed}/{len(results)} checks passed")
sys.exit(0 if passed == len(results) else 1)
