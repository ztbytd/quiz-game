import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const never = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["169.254.0.0", 16],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["198.18.0.0", 15],
] as const)
  never.addSubnet(network, prefix, "ipv4");
for (const address of ["100.100.100.200", "168.63.129.16"])
  never.addAddress(address, "ipv4");
for (const [network, prefix] of [
  ["::", 128],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
  ["64:ff9b::", 96],
  ["fd00:ec2::254", 128],
] as const)
  never.addSubnet(network, prefix, "ipv6");
const privateAddresses = new BlockList();
for (const [network, prefix] of [
  ["10.0.0.0", 8],
  ["127.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10],
] as const)
  privateAddresses.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::1", 128],
  ["fc00::", 7],
  ["fec0::", 10],
] as const)
  privateAddresses.addSubnet(network, prefix, "ipv6");

export function permittedProviderAddress(
  address: string,
  allowPrivate = false,
) {
  const family = isIP(address);
  if (!family) return false;
  const type = family === 4 ? "ipv4" : "ipv6";
  return (
    !never.check(address, type) &&
    (allowPrivate || !privateAddresses.check(address, type))
  );
}
function privateAddress(address: string) {
  const family = isIP(address);
  return (
    !!family && privateAddresses.check(address, family === 4 ? "ipv4" : "ipv6")
  );
}
const configurationError = (message: string) =>
  Object.assign(new Error(message), { statusCode: 400 });
export function normalizeProviderUrl(value: string, allowPrivate = false) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw configurationError("请输入有效的模型接口地址");
  }
  if (url.username || url.password || url.search || url.hash)
    throw configurationError("接口地址不能包含账号、密码、查询参数或锚点");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loopback =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    (isIP(host) === 4 && host.startsWith("127."));
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      allowPrivate &&
      (!isIP(host) || privateAddress(host))
    )
  )
    throw configurationError(
      "模型接口需要 HTTPS；本机和内网 HTTP 服务需由部署者开放私有地址",
    );
  if (
    host === "metadata.google.internal" ||
    (isIP(host) && !permittedProviderAddress(host, allowPrivate)) ||
    (!allowPrivate && (loopback || host.endsWith(".local")))
  )
    throw configurationError("该模型地址不在当前部署允许的范围内");
  return url.href.replace(/\/+$/, "");
}

/** Pin validated DNS addresses to the actual connection, with no redirect following. */
export function personalProviderRequest(
  allowPrivate = false,
  resolve = (host: string) => dnsLookup(host, { all: true, verbatim: true }),
) {
  return async (input: URL, init: RequestInit): Promise<Response> => {
    const url = new URL(normalizeProviderUrl(input.href, allowPrivate));
    return new Promise((resolveResponse, reject) => {
      const lookup = (host: string, options: any, done: any) => {
        void resolve(host)
          .then((addresses) => {
            if (
              !addresses.length ||
              addresses.some(
                (value) =>
                  !permittedProviderAddress(value.address, allowPrivate) ||
                  (url.protocol === "http:" && !privateAddress(value.address)),
              )
            )
              throw Object.assign(new Error("模型地址解析到不允许的网络"), {
                code: "AI_ADDRESS_BLOCKED",
              });
            if (options?.all) done(null, addresses);
            else done(null, addresses[0]!.address, addresses[0]!.family);
          })
          .catch((error) => done(error));
      };
      const request = url.protocol === "https:" ? httpsRequest : httpRequest;
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((value, name) => {
        headers[name] = value;
      });
      const outgoing = request(
        url,
        {
          method: init.method || "POST",
          headers: { ...headers, "accept-encoding": "identity" },
          signal: init.signal || undefined,
          lookup,
          agent: false,
        },
        (incoming) => {
          const status = incoming.statusCode || 502;
          if (status >= 300 && status < 400) {
            incoming.destroy();
            reject(
              Object.assign(new Error("模型接口重定向已拒绝"), {
                code: "AI_REDIRECT_BLOCKED",
              }),
            );
            return;
          }
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (value !== undefined)
              responseHeaders.set(
                name,
                Array.isArray(value) ? value.join(", ") : value,
              );
          }
          let bytes = 0,
            ended = false;
          incoming.pause();
          const body = new ReadableStream<Uint8Array>(
            {
              start(controller) {
                const failure = (error: Error) => {
                  if (ended) return;
                  ended = true;
                  controller.error(error);
                  incoming.destroy();
                };
                incoming.on("data", (chunk: Buffer) => {
                  if (ended) return;
                  bytes += chunk.length;
                  if (bytes > 2 * 1024 * 1024) {
                    failure(new Error("模型响应超过允许的大小"));
                    return;
                  }
                  controller.enqueue(chunk);
                  if ((controller.desiredSize || 0) <= 0) incoming.pause();
                });
                incoming.on("end", () => {
                  if (ended) return;
                  ended = true;
                  controller.close();
                });
                incoming.on("error", failure);
                incoming.on("aborted", () =>
                  failure(new Error("模型响应连接已中断")),
                );
                incoming.on("close", () => {
                  if (!ended) failure(new Error("模型响应连接已中断"));
                });
              },
              pull() {
                incoming.resume();
              },
              cancel() {
                ended = true;
                incoming.destroy();
              },
            },
            { highWaterMark: 64 * 1024, size: (chunk) => chunk.length },
          );
          try {
            if (status === 204 || status === 205) {
              void body.cancel();
              resolveResponse(
                new Response(null, { status, headers: responseHeaders }),
              );
            } else
              resolveResponse(
                new Response(body, {
                  status,
                  headers: responseHeaders,
                }),
              );
          } catch (error) {
            void body.cancel();
            reject(error);
          }
        },
      );
      outgoing.on("error", reject);
      if (typeof init.body === "string" || init.body instanceof Uint8Array)
        outgoing.end(init.body);
      else outgoing.end();
    });
  };
}
