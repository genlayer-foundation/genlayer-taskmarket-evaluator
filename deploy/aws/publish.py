"""Publish the tested main commit from an ARM64 GitHub-hosted runner."""
import json
import mimetypes
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
import urllib.request
import uuid
from render_explorer_previews import render_explorers

SERVICE = "taskmarket-evaluator-testnet"
REGISTRY = "245374728431.dkr.ecr.us-east-1.amazonaws.com"
BUCKET = SERVICE + "-245374728431-us-east-1"
SITE = SERVICE + "-receipts-245374728431-us-east-1"
MAIN = "https://api.github.com/repos/genlayer-foundation/genlayer-taskmarket-evaluator/git/ref/heads/main"


def command(*args):
    return subprocess.check_output(args, text=True).strip()


def at_head(sha):
    with urllib.request.urlopen(MAIN,timeout=15) as result:
        return json.load(result)["object"]["sha"] == sha


def publish(sha):
    assert re.fullmatch("[a-f0-9]{40}",sha) and command("git","rev-parse","HEAD") == sha
    if not at_head(sha):
        print("Superseded by main before publishing")
        return
    tag = "git-" + sha
    digest = command("aws","ecr","batch-get-image","--repository-name",SERVICE,"--image-ids","imageTag="+tag,
                     "--query","images[0].imageId.imageDigest","--output","text")
    if digest == "None":
        image = REGISTRY + "/" + SERVICE + ":" + tag
        subprocess.run(["docker","build","--platform","linux/arm64","-t",image,"."],check=True)
        password = subprocess.check_output(["aws","ecr","get-login-password"])
        subprocess.run(["docker","login","--username","AWS","--password-stdin",REGISTRY],input=password,check=True)
        subprocess.run(["docker","push",image],check=True)
    request = uuid.uuid4().hex
    print("Release command",command("aws","ssm","send-command","--instance-ids","i-0d6216e45f2b7eb66",
          "--document-name","InternetCourtTaskmarketRelease","--parameters",json.dumps({"commit":[sha],"request":[request]}),
          "--query","Command.CommandId","--output","text"),flush=True)
    key = "delivery/receipts/"+request+".json"
    with tempfile.TemporaryDirectory() as tmp:
        receipt = Path(tmp)/"receipt.json"
        for _ in range(95):
            response = subprocess.run(["aws","s3api","get-object","--bucket",BUCKET,"--key",key,str(receipt)],
                                      capture_output=True)
            if response.returncode == 0:
                break
            time.sleep(10)
        else:
            raise TimeoutError("Host did not acknowledge the release")
        record = json.loads(receipt.read_text())
        if (record.get("commit"),record.get("request")) != (sha,request):
            raise RuntimeError("Host release receipt does not match request")
        if record["status"] == "superseded":
            return
        if record["status"] != "deployed":
            raise RuntimeError("Host release failed; inspect the fixed release command")
        print("Worker startup states:",record["workers"],flush=True)
        if not at_head(sha):
            return
        previews = Path(tmp)/"previews"
        render_explorers(Path("site/explorer.html").read_text(),previews)
        files = [(f,f.relative_to("site").as_posix()) for f in Path("site").rglob("*") if f.is_file()]
        files.extend((f,"assets/previews/"+f.name) for f in previews.glob("*.html"))
        for path,key in sorted(files,key=lambda pair:(pair[1].endswith(".html"),pair[1])):
            if path.is_symlink() or not (key.startswith("assets/") or key in ("index.html","explorer.html","case.html")):
                raise ValueError("Unexpected site asset")
            mime = "text/javascript" if path.suffix==".mjs" else mimetypes.guess_type(key)[0] or "application/octet-stream"
            command("aws","s3api","put-object","--bucket",SITE,"--key",key,"--body",str(path),
                    "--content-type",mime,"--cache-control","public, max-age=60")
    print("Released application and website at "+sha)


if __name__ == "__main__":
    publish(os.environ["GITHUB_SHA"])
