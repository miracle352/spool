"""Hosted accounts stay inside their own buckets and limit, and stay hidden from everyone else.
Usage: SPOOL_HOSTED_FREE_GB=0.002 SPOOL_HOSTED_PER_IP=4 SPOOL_DEMO_KEY=AK:SK node src/cli.js dev --port 9310 &
       python3 test/accounts.py http://localhost:9310 <owner ak> <owner sk>"""
import json
import os
import sys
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
MiB = 1 << 20


def check(name, ok):
    global fails
    print(("  PASS  " if ok else "  FAIL  ") + name)
    fails += 0 if ok else 1


def code_of(fn):
    try:
        fn()
        return 200
    except ClientError as e:
        return e.response["ResponseMetadata"]["HTTPStatusCode"]


def post(path, body):
    r = urllib.request.Request(ep + path, method="POST", data=json.dumps(body).encode(), headers={"content-type": "application/json"})
    try:
        with urllib.request.urlopen(r) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def api(method, path, ak, sk, body=b""):
    req = AWSRequest(method=method, url=ep + path, data=body)
    S3SigV4Auth(Credentials(ak, sk), "s3", "us-east-1").add_auth(req)
    r = urllib.request.Request(ep + path, method=method, headers=dict(req.headers), data=body if method != "GET" else None)
    try:
        with urllib.request.urlopen(r) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}") if e.headers.get("content-type", "").startswith("application/json") else None


def client(a):
    return boto3.client("s3", endpoint_url=ep, aws_access_key_id=a["accessKey"], aws_secret_access_key=a["secretKey"], region_name="us-east-1", config=cfg)


# ---------- sign-up ----------
code, _ = post("/_spool/signup", {"bucket": "alice-videos", "public": True})
check("sign-up needs the terms accepted", code == 400)
code, a = post("/_spool/signup", {"bucket": "alice-videos", "public": True, "terms": True})
check("sign-up gives keys, the endpoint and the first bucket", code == 200 and a["accessKey"].startswith("SPACCT") and a["secretKey"] and a["buckets"] == ["alice-videos"] and a["endpoint"])
code, b = post("/_spool/signup", {"bucket": "bob-private", "terms": True})
check("a second account signs up with a private bucket", code == 200)
check("a taken bucket name is refused", post("/_spool/signup", {"bucket": "alice-videos", "terms": True})[0] == 409)
check("reserved names are refused", post("/_spool/signup", {"bucket": "agents", "terms": True})[0] == 400 and post("/_spool/signup", {"bucket": "trial-12345678", "terms": True})[0] == 400)
check("bad bucket names are refused", post("/_spool/signup", {"bucket": "No Spaces!", "terms": True})[0] == 400)

A, B = client(a), client(b)

# ---------- own buckets only ----------
A.put_object(Bucket="alice-videos", Key="clip.mp4", Body=b"v" * 1000, ContentType="video/mp4")
check("an account uploads to its own bucket", A.get_object(Bucket="alice-videos", Key="clip.mp4")["Body"].read() == b"v" * 1000)
check("an account lists only its own buckets", [x["Name"] for x in A.list_buckets()["Buckets"]] == ["alice-videos"])
check("an account can't read another account's bucket", code_of(lambda: B.get_object(Bucket="alice-videos", Key="clip.mp4")) == 403)
check("an account can't list another account's bucket", code_of(lambda: B.list_objects_v2(Bucket="alice-videos")) == 403)
check("an account can't upload into another account's bucket", code_of(lambda: B.put_object(Bucket="alice-videos", Key="x", Body=b"x")) == 403)
check("an account can't delete from another account's bucket", code_of(lambda: B.delete_object(Bucket="alice-videos", Key="clip.mp4")) == 403)
check("an account can't copy out of another account's bucket", code_of(lambda: B.copy_object(Bucket="bob-private", Key="stolen", CopySource="alice-videos/clip.mp4")) == 403)
check("an account can't touch the owner's buckets", code_of(lambda: A.list_objects_v2(Bucket="agents")) in (403, 404))

# ---------- making and removing buckets ----------
check("an account makes a second bucket", code_of(lambda: A.create_bucket(Bucket="alice-photos")) == 200)
check("the new bucket is listed for its account", sorted(x["Name"] for x in A.list_buckets()["Buckets"]) == ["alice-photos", "alice-videos"])
check("someone else's bucket name can't be taken", code_of(lambda: B.create_bucket(Bucket="alice-photos")) == 409)
check("an account deletes its own empty bucket", code_of(lambda: A.delete_bucket(Bucket="alice-photos")) == 200 and "alice-photos" not in [x["Name"] for x in A.list_buckets()["Buckets"]])
check("the deleted bucket name is free again", code_of(lambda: B.create_bucket(Bucket="alice-photos")) == 200)

# ---------- limit ----------
code, st = api("GET", "/_spool/account", a["accessKey"], a["secretKey"])
free = st["freeBytes"]
check("the account page shows usage, the free allowance and balance", code == 200 and st["used"] == 1000 and free > 0 and st["balance"] == "0.000000")
check("an upload that fits the free allowance goes through", code_of(lambda: A.put_object(Bucket="alice-videos", Key="fits.bin", Body=b"f" * (free - 2000))) == 200)
check("past the free allowance with no balance, uploads stop", code_of(lambda: A.put_object(Bucket="alice-videos", Key="over.bin", Body=b"o" * 5000)) == 403)
check("over the limit, reading still works", A.get_object(Bucket="alice-videos", Key="clip.mp4")["Body"].read() == b"v" * 1000)
check("overwriting a file with the same size still fits", code_of(lambda: A.put_object(Bucket="alice-videos", Key="fits.bin", Body=b"g" * (free - 2000))) == 200)
A.delete_object(Bucket="alice-videos", Key="fits.bin")
check("after deleting, uploads go through again", code_of(lambda: A.put_object(Bucket="alice-videos", Key="again.bin", Body=b"a" * 5000)) == 200)
mp = A.create_multipart_upload(Bucket="alice-videos", Key="big.bin")
part = b"p" * (free // 2 + 1)
r1 = code_of(lambda: A.upload_part(Bucket="alice-videos", Key="big.bin", UploadId=mp["UploadId"], PartNumber=1, Body=part))
r2 = code_of(lambda: A.upload_part(Bucket="alice-videos", Key="big.bin", UploadId=mp["UploadId"], PartNumber=2, Body=part))
check("multipart parts count against the limit", r1 == 200 and r2 == 403)
A.abort_multipart_upload(Bucket="alice-videos", Key="big.bin", UploadId=mp["UploadId"])

# ---------- keys ----------
code, k2 = api("POST", "/_spool/account/keys", a["accessKey"], a["secretKey"], json.dumps({"label": "laptop"}).encode())
check("an account makes a second key", code == 200 and k2["accessKey"].startswith("SPACCT"))
A2 = client(k2)
check("the second key works on the same buckets", A2.get_object(Bucket="alice-videos", Key="clip.mp4")["Body"].read() == b"v" * 1000)
check("an account can't remove the key it's signed in with", api("DELETE", f"/_spool/account/keys?accessKey={a['accessKey']}", a["accessKey"], a["secretKey"])[0] == 400)
check("an account removes its other key", api("DELETE", f"/_spool/account/keys?accessKey={k2['accessKey']}", a["accessKey"], a["secretKey"])[0] == 200)
check("a removed key stops working", code_of(lambda: A2.list_buckets()) == 403)
check("one account can't remove another account's key", api("DELETE", f"/_spool/account/keys?accessKey={a['accessKey']}", b["accessKey"], b["secretKey"])[0] == 404)
code, view = api("GET", "/_spool/account", a["accessKey"], a["secretKey"])
check("the account page never sends secrets back", code == 200 and a["secretKey"] not in json.dumps(view))

# ---------- owner tools are off-limits ----------
for path in ["/_spool/sweep", "/_spool/checkpoint", "/_spool/repair?bucket=alice-videos&key=clip.mp4", "/_spool/takedown?bucket=bob-private", "/_spool/deweb?source=console"]:
    method = "GET" if "deweb" in path else "POST"
    check(f"an account can't use {path.split('?')[0]}", api(method, path, a["accessKey"], a["secretKey"])[0] == 403)
check("an account can't read reports", api("GET", "/_spool/reports", a["accessKey"], a["secretKey"])[0] == 403)
check("an account can't look up another account's files", api("GET", "/_spool/object?bucket=bob-private&key=x", a["accessKey"], a["secretKey"])[0] == 403)
code, st = api("GET", "/_spool/status", a["accessKey"], a["secretKey"])
check("an account's status shows only its own buckets", code == 200 and sorted(x["name"] for x in st["buckets"]) == ["alice-videos"] and "account" in st)
check("top-ups say plainly when they aren't open", api("POST", "/_spool/account/topup?amount=1", a["accessKey"], a["secretKey"])[0] == 400)

# ---------- owner and demo key ----------
check("the owner still sees every bucket", {"alice-videos", "bob-private"} <= {x["Name"] for x in owner.list_buckets()["Buckets"]})
demo = os.environ.get("SPOOL_DEMO_KEY")
if demo:
    dak, dsk = demo.split(":", 1)
    D = boto3.client("s3", endpoint_url=ep, aws_access_key_id=dak, aws_secret_access_key=dsk, region_name="us-east-1", config=cfg)
    names = {x["Name"] for x in D.list_buckets()["Buckets"]}
    check("the public demo key doesn't list account buckets", not ({"alice-videos", "bob-private", "alice-photos"} & names))
    check("the public demo key can't read an account's files", code_of(lambda: D.get_object(Bucket="alice-videos", Key="clip.mp4")) in (403, 404))
    code, st = api("GET", "/_spool/status", dak, dsk)
    check("the public demo status hides account buckets", code == 200 and not any(x["name"] in ("alice-videos", "bob-private") for x in st["buckets"]))

# ---------- upgrading a test key ----------
r = urllib.request.Request(ep + "/_spool/trial", method="POST", data=b"")
with urllib.request.urlopen(r) as resp:
    t = json.loads(resp.read())
T = boto3.client("s3", endpoint_url=ep, aws_access_key_id=t["accessKey"], aws_secret_access_key=t["secretKey"], region_name="us-east-1", config=cfg)
T.put_object(Bucket=t["bucket"], Key="keep.txt", Body=b"keep me")
code, u = api("POST", "/_spool/account/upgrade", t["accessKey"], t["secretKey"], json.dumps({"terms": True}).encode())
check("a test key upgrades into an account", code == 200 and u["buckets"] == [t["bucket"]])
U = client(u)
check("the upgraded account keeps the test key's files", U.get_object(Bucket=t["bucket"], Key="keep.txt")["Body"].read() == b"keep me")
check("the old test key stops working after the upgrade", code_of(lambda: T.list_buckets()) == 403)

# ---------- sign-up limit ----------
codes = [post("/_spool/signup", {"bucket": f"limit-{i}", "terms": True})[0] for i in range(3)]
check("sign-ups are limited per visitor per day", 429 in codes)

# ---------- reports and takedowns ----------
check("a report needs a reason", post("/_spool/report", {"bucket": "alice-videos", "key": "clip.mp4"})[0] == 400)
check("anyone can report a public file", post("/_spool/report", {"bucket": "alice-videos", "key": "clip.mp4", "reason": "not theirs"})[0] == 200)
code, rp = api("GET", "/_spool/reports", oak, osk)
check("the owner reads reports", code == 200 and rp["reports"][0]["reason"] == "not theirs")
code, td = api("POST", "/_spool/takedown?bucket=alice-videos&key=clip.mp4&reason=reported", oak, osk)
check("the owner takes a file down", code == 200 and td["removed"] == 1 and code_of(lambda: A.get_object(Bucket="alice-videos", Key="clip.mp4")) == 404)

print()
print("all account checks passed" if not fails else f"{fails} account checks failed")
sys.exit(1 if fails else 0)
