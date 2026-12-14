# Optional backend patches

本仓库只包含 GPLv2 许可的 `smanga` 主仓代码。

构建镜像时 `Dockerfile` 会从上游 `lkw199711/smanga-adonis` 拉取固定 commit；后端仓库的
`package.json` 标注为 `UNLICENSED` 且没有 LICENSE 文件，因此本仓库**不包含、也不重新分发**
后端源码或后端补丁。向公众分发包含该后端的镜像前，请先取得上游作者授权。

如果你拥有授权或合法的自用修复，可以把补丁文件命名为 `*.patch` 放在本目录，`Dockerfile`
会在构建时按文件名顺序自动应用。目录中没有 `*.patch` 时，构建的是上游未打补丁的后端。

也可以直接使用你有权访问的私有后端镜像仓：

```bash
docker build \
  --build-arg SMANGA_ADONIS_REPO=https://github.com/<account>/<private-repo>.git \
  --build-arg SMANGA_ADONIS_COMMIT=<full-sha> \
  --build-arg SMANGA_ADONIS_APPLY_PATCH=false \
  -t smanga-nodejs:julao-smanga .
```
