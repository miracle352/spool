# The same with boto3 (pip install boto3). Usage: SPOOL_ENDPOINT=... SPOOL_ACCESS_KEY=... SPOOL_SECRET_KEY=...
# SPOOL_BUCKET=... python3 upload.py
import os, boto3
from botocore.config import Config

s3 = boto3.client(
    "s3",
    endpoint_url=os.environ["SPOOL_ENDPOINT"],
    aws_access_key_id=os.environ["SPOOL_ACCESS_KEY"],
    aws_secret_access_key=os.environ["SPOOL_SECRET_KEY"],
    region_name="us-east-1",
    config=Config(s3={"addressing_style": "path"}, request_checksum_calculation="when_required"),
)
bucket = os.environ["SPOOL_BUCKET"]
body = os.urandom(2_500_000)
s3.put_object(Bucket=bucket, Key="quickstart/python.bin", Body=body, ContentType="application/octet-stream")
back = s3.get_object(Bucket=bucket, Key="quickstart/python.bin")["Body"].read()
part = s3.get_object(Bucket=bucket, Key="quickstart/python.bin", Range="bytes=1000-1999")["Body"].read()
assert back == body and part == body[1000:2000]
print("ok  boto3: 2.5 MB put, get and a range read match")
