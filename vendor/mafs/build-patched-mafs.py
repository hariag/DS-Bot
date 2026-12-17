import argparse,base64,gzip,hashlib,io,json,pathlib,re,tarfile
cli=argparse.ArgumentParser()
cli.add_argument("input",type=pathlib.Path)
cli.add_argument("output",type=pathlib.Path)
a=cli.parse_args()
raw=a.input.read_bytes()
expected="STRvoHPY2Pa7iOPVH5QRP5hqgSh4OEBZWp4kpW8XUElaPJpirFMhKbEG863o0f5uQ1Ho+qexKqEAtNZkmdk29w=="
assert base64.b64encode(hashlib.sha512(raw).digest()).decode()==expected, "wrong upstream archive"
expected_paths={"LICENSE","README.md","package.json","build/index.cjs","build/index.cjs.map","build/index.d.ts","build/index.js","build/index.js.map","core.css","font.css"}
with tarfile.open(fileobj=io.BytesIO(raw),mode="r:gz") as source:
    assert all(x.isfile() and x.name.startswith("package/") for x in source)
    files={x.name.removeprefix("package/"):source.extractfile(x).read() for x in source}
assert set(files)==expected_paths
metadata=json.loads(files["package.json"])
assert metadata["name"]=="mafs" and metadata["version"]=="0.21.0" and metadata["license"]=="MIT"
assert metadata["dependencies"]["use-resize-observer"]=="^9"
metadata["version"]="0.21.0-dsb.1"
metadata["dependencies"]["use-resize-observer"]="10.0.0"
files["package.json"]=(json.dumps(metadata, indent=2, ensure_ascii=False)+"\n").encode()
for file,old,new in [
    ("build/index.js",b'import useResizeObserver from "use-resize-observer";',b'import { useResizeObserver } from "use-resize-observer";'),
    ("build/index.cjs",b'import_use_resize_observer.default',b'import_use_resize_observer.useResizeObserver'),
]:
    assert files[file].count(old)==1, (file,old)
    # The official source maps contain the old import/call site, so don't ship stale maps.
    files[file]=re.sub(rb"(?m)^//# sourceMappingURL=[^\r\n]+\r?\n?",b"",files[file].replace(old,new))
    files.pop(file+".map")
with a.output.open("wb") as out, gzip.GzipFile(fileobj=out, mode="wb", mtime=0, filename="") as tmp, tarfile.open(fileobj=tmp,mode="w",format=tarfile.USTAR_FORMAT) as tar:
    for name,b in sorted(files.items()):
        item=tarfile.TarInfo("package/"+name)
        item.size=len(b)
        item.mode=0o644
        tar.addfile(item,io.BytesIO(b))
