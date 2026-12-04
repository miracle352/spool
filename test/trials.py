"""Test keys stay inside their own bucket and quota.
Usage: SPOOL_TRIAL_MIB=2 node src/cli.js dev --port 9310 &   then   python3 test/trials.py http://localhost:9310 <owner ak> <owner sk>"""
import json
import os
import sys
import time
import urllib.request

import boto3
from botocore.auth import S3SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.config import Config
from botocore.credentials import Credentials
from botocore.exceptions import ClientError

ep, oak, osk = sys.argv[1:4]
cfg = Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1})
owner = boto3.client("s3", endpoint_url=ep, aws_access_key_id=oak, aws_secret_access_key=osk, region_name="us-east-1", config=cfg)
fails = 0


def check(name, ok):
    global fails
    print(("  PASS  " if ok else "  FAIL  ") + name)
    fails += 0 if ok else 1


def denied(fn):
    try:
        fn()
        return False
    except ClientError as e:
        return e.response["ResponseMetadata"]["HTTPStatusCode"] in (403, 411)


def _ok(fn):
    try:
        fn()
        return True
    except ClientError:
        return False


def api(method, path, ak, sk):
    req = AWSRequest(method=method, url=ep + path, data=b"")
    S3SigV4Auth(Credentials(ak, sk), "s3", "us-east-1").add_auth(req)
    r = urllib.request.Request(ep + path, method=method, headers=dict(req.headers), data=b"" if method != "GET" else None)
    try:
        with urllib.request.urlopen(r) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, None


def new_trial():
    r = urllib.request.Request(ep + "/_spool/trial", method="POST", data=b"")
    with urllib.request.urlopen(r) as resp:
        return json.loads(resp.read())


owner.create_bucket(Bucket="owner-private")
owner.put_object(Bucket="owner-private", Key="secret.txt", Body=b"owner only")

t = new_trial()
check("test key comes with its own trial bucket", t["bucket"].startswith("trial-") and t["accessKey"].startswith("SPTRIAL"))
s3 = boto3.client("s3", endpoint_url=ep, aws_access_key_id=t["accessKey"], aws_secret_access_key=t["secretKey"], region_name="us-east-1", config=cfg)
names = [b["Name"] for b in s3.list_buckets()["Buckets"]]
check("list buckets shows only its own bucket", names == [t["bucket"]])
s3.put_object(Bucket=t["bucket"], Key="hello.txt", Body=b"hi from a test key")
check("store and read in its own bucket", s3.get_object(Bucket=t["bucket"], Key="hello.txt")["Body"].read() == b"hi from a test key")
check("can't read another bucket", denied(lambda: s3.get_object(Bucket="owner-private", Key="secret.txt")))
check("can't list another bucket", denied(lambda: s3.list_objects_v2(Bucket="owner-private")))
check("can't write another bucket", denied(lambda: s3.put_object(Bucket="owner-private", Key="x", Body=b"x")))
check("can't create buckets", denied(lambda: s3.create_bucket(Bucket="trial-made-up")))
check("can't delete its bucket", denied(lambda: s3.delete_bucket(Bucket=t["bucket"])))
check("can't copy out of another bucket", denied(lambda: s3.copy_object(Bucket=t["bucket"], Key="stolen.txt", CopySource={"Bucket": "owner-private", "Key": "secret.txt"})))
check("can't delete in another bucket", denied(lambda: s3.delete_object(Bucket="owner-private", Key="secret.txt")))
check("owner file still intact", owner.get_object(Bucket="owner-private", Key="secret.txt")["Body"].read() == b"owner only")
check("quota stops a too-big upload", denied(lambda: s3.put_object(Bucket=t["bucket"], Key="big.bin", Body=b"x" * (t["quota"] + 1))))
# Multipart parts count as they arrive, so one big upload can't land past the quota (found by a tester: 110 of 100 MiB).
mp = s3.create_multipart_upload(Bucket=t["bucket"], Key="multi.bin")
part = b"y" * (t["quota"] // 2 + 1024)
s3.upload_part(Bucket=t["bucket"], Key="multi.bin", UploadId=mp["UploadId"], PartNumber=1, Body=part)
check("multipart parts count toward the quota", denied(lambda: s3.upload_part(Bucket=t["bucket"], Key="multi.bin", UploadId=mp["UploadId"], PartNumber=2, Body=part)))
check("re-sending the same part number is still allowed", _ok(lambda: s3.upload_part(Bucket=t["bucket"], Key="multi.bin", UploadId=mp["UploadId"], PartNumber=1, Body=part)))
s3.abort_multipart_upload(Bucket=t["bucket"], Key="multi.bin", UploadId=mp["UploadId"])
# Parallel parts: each must count against the others still streaming in.
import threading
mp = s3.create_multipart_upload(Bucket=t["bucket"], Key="par.bin")
piece = b"z" * (t["quota"] // 4)
results = []
def send(n):
    results.append(_ok(lambda: s3.upload_part(Bucket=t["bucket"], Key="par.bin", UploadId=mp["UploadId"], PartNumber=n, Body=piece)))
threads = [threading.Thread(target=send, args=(n,)) for n in range(1, 9)]
[th.start() for th in threads]; [th.join() for th in threads]
check(f"parallel parts stop at the quota ({sum(results)} of 8 accepted)", 1 <= sum(results) <= 4)
s3.abort_multipart_upload(Bucket=t["bucket"], Key="par.bin", UploadId=mp["UploadId"])
long_link = s3.generate_presigned_url("get_object", Params={"Bucket": t["bucket"], "Key": "hello.txt"}, ExpiresIn=3 * 86400)
try:
    urllib.request.urlopen(long_link)
    check("presigned links over 24 h are refused", False)
except urllib.error.HTTPError as e:
    check("presigned links over 24 h are refused", e.code == 403)
short_link = s3.generate_presigned_url("get_object", Params={"Bucket": t["bucket"], "Key": "hello.txt"}, ExpiresIn=3600)
check("presigned links up to 24 h work", urllib.request.urlopen(short_link).read() == b"hi from a test key")
code, st = api("GET", "/_spool/status", t["accessKey"], t["secretKey"])
check("status shows only its own bucket and quota", code == 200 and [b["name"] for b in st["buckets"]] == [t["bucket"]] and st["trial"]["quota"] == t["quota"]
      and all(e.get("bucket") == t["bucket"] for e in st["events"]))
check("can't open another bucket's object details", api("GET", "/_spool/object?bucket=owner-private&key=secret.txt", t["accessKey"], t["secretKey"])[0] == 403)
check("can't make share links", api("POST", f"/_spool/share?bucket={t['bucket']}&key=hello.txt", t["accessKey"], t["secretKey"])[0] == 403)
check("can't run sweeps", api("POST", "/_spool/sweep", t["accessKey"], t["secretKey"])[0] == 403)
code, st = api("GET", "/_spool/status", oak, osk)
check("owner still sees everything", code == 200 and {"owner-private", t["bucket"]} <= {b["name"] for b in st["buckets"]})

demo = os.environ.get("SPOOL_DEMO_KEY")
if demo:
    dak, dsk = demo.split(":", 1)
    d3 = boto3.client("s3", endpoint_url=ep, aws_access_key_id=dak, aws_secret_access_key=dsk, region_name="us-east-1", config=cfg)
    check("public demo key doesn't list test buckets", not any(b["Name"].startswith("trial-") for b in d3.list_buckets()["Buckets"]))
    check("public demo key can't read a test bucket", denied(lambda: d3.get_object(Bucket=t["bucket"], Key="hello.txt")) or not _ok(lambda: d3.get_object(Bucket=t["bucket"], Key="hello.txt")))
    code, st = api("GET", "/_spool/status", dak, dsk)
    check("public demo status hides test buckets", code == 200 and not any(b["name"].startswith("trial-") for b in st["buckets"]))
    check("public demo can't open test-bucket details", api("GET", f"/_spool/object?bucket={t['bucket']}&key=hello.txt", dak, dsk)[0] in (403, 404))

made = 1
while True:
    try:
        new_trial()
        made += 1
    except urllib.error.HTTPError as e:
        check(f"limit per visitor per day ({made} keys, then {e.code})", e.code == 429)
        break
    if made > 20:
        check("limit per visitor per day", False)
        break

print("\n" + (f"{fails} failed" if fails else "all test-key checks passed"))
sys.exit(1 if fails else 0)
