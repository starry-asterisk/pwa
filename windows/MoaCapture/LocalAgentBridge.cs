using System;
using System.IO;
using System.Net;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace MoaCapture;

internal static class LocalAgentBridge
{
    private const string BaseAddress = "http://127.0.0.1:41737/";
    private const string Host = "127.0.0.1:41737";
    private const string ProductionOrigin = "https://starry-asterisk.github.io";
    private const int MaximumBodyBytes = 48 * 1024 * 1024;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    internal static async Task<int> RunAsync(LocalNoteStore store, CancellationToken cancellationToken = default)
    {
        using var listener = new HttpListener();
        listener.Prefixes.Add(BaseAddress);
        // No LAN interfaces or arbitrary Host values are accepted.
        try { listener.Start(); }
        catch (HttpListenerException exception)
        {
            AppPaths.Log(exception);
            return 1;
        }

        using var shutdown = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        using var stopListener = shutdown.Token.Register(listener.Stop);
        var cloudWorker = AgentCloudSync.RunAsync(store, shutdown.Token);
        try
        {
            while (!shutdown.IsCancellationRequested)
            {
                var context = await listener.GetContextAsync().ConfigureAwait(false);
                await RespondAsync(store, context, shutdown.Cancel, shutdown.Token).ConfigureAwait(false);
            }
            return 0;
        }
        catch (HttpListenerException) when (shutdown.IsCancellationRequested) { return 0; }
        catch (ObjectDisposedException) when (shutdown.IsCancellationRequested) { return 0; }
        finally
        {
            await shutdown.CancelAsync().ConfigureAwait(false);
            try { await cloudWorker.ConfigureAwait(false); }
            catch (OperationCanceledException) when (shutdown.IsCancellationRequested) { }
        }
    }

    private static async Task RespondAsync(LocalNoteStore store, HttpListenerContext context, Action stop, CancellationToken shutdown)
    {
        var request = context.Request;
        var response = context.Response;
        bool disconnected = false;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(shutdown);
        deadline.CancelAfter(TimeSpan.FromSeconds(15));
        var cancellationToken = deadline.Token;
        response.Headers["Cache-Control"] = "no-store";
        response.Headers["X-Content-Type-Options"] = "nosniff";
        try
        {
            string? origin = request.Headers["Origin"];
            if (!string.Equals(request.Headers["Host"], Host, StringComparison.Ordinal)
                || request.RemoteEndPoint?.Address is not { } peer || !IPAddress.IsLoopback(peer)
                || !OriginAllowed(origin))
            {
                response.StatusCode = 403;
                return;
            }

            response.Headers["Access-Control-Allow-Origin"] = origin;
            response.Headers["Vary"] = "Origin, Access-Control-Request-Private-Network";
            if (request.HttpMethod == "OPTIONS")
            {
                response.Headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
                response.Headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
                response.Headers["Access-Control-Allow-Private-Network"] = "true";
                response.StatusCode = 204;
                return;
            }

            string path = request.Url!.AbsolutePath;
            if (path == "/v1/status" && request.HttpMethod == "GET")
            {
                await WriteAsync(response, 200, new { version = 2, linked = LocalAgentPairing.IsLinked() }, cancellationToken);
                return;
            }

            if (path == "/v1/pair/complete" && request.HttpMethod == "POST")
            {
                using var requestBody = await ReadAsync(request, 2_048, cancellationToken);
                var input = requestBody.RootElement;
                if (input.ValueKind != JsonValueKind.Object) throw new ArgumentException();
                var fields = input.EnumerateObject();
                if (!fields.MoveNext() || fields.Current.Name != "verifier" || fields.Current.Value.ValueKind != JsonValueKind.String)
                    throw new ArgumentException();
                string? verifier = fields.Current.Value.GetString();
                if (fields.MoveNext() || !LocalAgentPairing.IsPairingHex(verifier)) throw new ArgumentException();

                string? token = LocalAgentPairing.CompleteApproval(verifier, origin!);
                if (token is null)
                {
                    await WriteAsync(response, 202, new { pending = true }, cancellationToken);
                    return;
                }
                LocalAgentStartup.AfterPairing();
                await WriteAsync(response, 200, new { token }, cancellationToken);
                return;
            }

            if (path == "/v1/pair" && request.HttpMethod == "POST")
            {
                using var requestBody = await ReadAsync(request, 2_048, cancellationToken);
                var input = requestBody.RootElement;
                if (input.ValueKind != JsonValueKind.Object || !input.TryGetProperty("code", out var code)
                    || code.ValueKind != JsonValueKind.String) throw new ArgumentException();
                string? token = LocalAgentPairing.Pair(code.GetString(), origin!);
                if (token is null)
                {
                    await WriteAsync(response, 401, new { error = "연결 코드가 일치하지 않거나 만료됐어요." }, cancellationToken);
                    return;
                }
                LocalAgentStartup.AfterPairing();
                await WriteAsync(response, 200, new { token }, cancellationToken);
                return;
            }

            if (!LocalAgentPairing.IsAuthorized(request.Headers["Authorization"], origin!))
            {
                await WriteAsync(response, 401, new { error = "모아 에이전트 연결을 확인해 주세요." }, cancellationToken);
                return;
            }

            switch (path, request.HttpMethod)
            {
                case ("/v1/state", "GET"):
                    await WriteAsync(response, 200, store.ReadBrowserState(), cancellationToken);
                    break;
                case ("/v1/state", "POST"):
                    using (var requestBody = await ReadAsync(request, MaximumBodyBytes, cancellationToken))
                    {
                        var result = store.ApplyBrowserState(requestBody.RootElement);
                        await WriteAsync(response, 200, result, cancellationToken);
                    }
                    break;
                case ("/v1/cloud", "POST"):
                    using (var requestBody = await ReadAsync(request, 16_384, cancellationToken))
                    {
                        AgentCloudSync.SetConfiguration(store, requestBody.RootElement);
                        await WriteAsync(response, 200, new { ok = true }, cancellationToken);
                    }
                    break;
                case ("/v1/unpair", "POST"):
                    AgentCloudSync.SetConfiguration(store, JsonSerializer.SerializeToElement<object?>(null));
                    LocalAgentPairing.Clear();
                    LocalAgentStartup.RemoveRunRegistration();
                    disconnected = true;
                    await WriteAsync(response, 200, new { ok = true }, cancellationToken);
                    break;
                default:
                    await WriteAsync(response, 404, new { error = "지원하지 않는 모아 작업입니다." }, cancellationToken);
                    break;
            }
        }
        catch (LocalNoteConflictException)
        {
            await WriteErrorAsync(response, 409, "메모가 변경됐어요. 최신 메모를 불러온 뒤 다시 시도해 주세요.", cancellationToken);
        }
        catch (RequestTooLargeException)
        {
            await WriteErrorAsync(response, 413, "요청이 너무 커요. 메모를 나눠서 다시 시도해 주세요.", cancellationToken);
        }
        catch (Exception exception) when (exception is ArgumentException or JsonException)
        {
            await WriteErrorAsync(response, 400, "모아 요청 형식을 확인해 주세요.", cancellationToken);
        }
        catch (Exception exception) when (exception is OperationCanceledException or HttpListenerException or IOException)
        {
            // Disconnects and deadlines can occur while the browser is closing.
            if (!cancellationToken.IsCancellationRequested && exception is IOException)
                await WriteErrorAsync(response, 500, "로컬 저장소를 열지 못했어요.", cancellationToken);
        }
        catch (Exception exception)
        {
            // Keep error logs free of note text, request bodies and credentials.
            AppPaths.Log(new InvalidOperationException($"Local agent bridge failed ({exception.GetType().Name})."));
            await WriteErrorAsync(response, 500, "로컬 메모를 처리하지 못했어요.", cancellationToken);
        }
        finally
        {
            try { response.Close(); }
            catch (HttpListenerException) { }
            catch (ObjectDisposedException) { }
            if (disconnected) stop();
        }
    }

    internal static bool OriginAllowed(string? origin)
    {
        if (string.Equals(origin, ProductionOrigin, StringComparison.Ordinal)) return true;
#if DEBUG
        return origin is "http://127.0.0.1:4173" or "http://127.0.0.1:5173";
#else
        return false;
#endif
    }

    private static async Task<JsonDocument> ReadAsync(HttpListenerRequest request, int cap, CancellationToken cancellationToken)
    {
        string? contentType = request.ContentType?.Split(';', 2)[0].Trim();
        if (!string.Equals(contentType, "application/json", StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException();
        if (request.ContentLength64 > cap) throw new RequestTooLargeException();

        using var buffer = new MemoryStream();
        var bytes = new byte[32_768];
        int read;
        while ((read = await request.InputStream.ReadAsync(bytes, cancellationToken).ConfigureAwait(false)) != 0)
        {
            if (buffer.Length + read > cap) throw new RequestTooLargeException();
            buffer.Write(bytes, 0, read);
        }
        buffer.Position = 0;
        return await JsonDocument.ParseAsync(buffer, new JsonDocumentOptions { MaxDepth = 40 }, cancellationToken);
    }

    private static async Task WriteErrorAsync(HttpListenerResponse response, int code, string message, CancellationToken cancellationToken)
    {
        try { await WriteAsync(response, code, new { error = message }, cancellationToken); }
        catch (Exception exception) when (exception is OperationCanceledException or HttpListenerException
            or ObjectDisposedException or IOException or ProtocolViolationException or InvalidOperationException) { }
    }

    private static async Task WriteAsync(HttpListenerResponse response, int code, object result, CancellationToken cancellationToken)
    {
        var payload = JsonSerializer.SerializeToUtf8Bytes(result, JsonOptions);
        response.StatusCode = code;
        response.ContentType = "application/json; charset=utf-8";
        response.ContentLength64 = payload.Length;
        await response.OutputStream.WriteAsync(payload, cancellationToken).ConfigureAwait(false);
    }

    private sealed class RequestTooLargeException : Exception;
}
