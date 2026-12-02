"""Call a Spool console API endpoint with SigV4. Usage: python3 test/api.py <endpoint> <ak> <sk> <METHOD> <path?query>"""
import json
import sys
import urllib.request

from botocore.auth import S3SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials

endpoint, ak, sk, method, path = sys.argv[1:6]
req = AWSRequest(method=method, url=endpoint + path, data=b"")
S3SigV4Auth(Credentials(ak, sk), "s3", "us-east-1").add_auth(req)
r = urllib.request.Request(endpoint + path, method=method, headers=dict(req.headers), data=b"" if method != "GET" else None)
print(json.dumps(json.loads(urllib.request.urlopen(r).read()), indent=1)[:3000])
