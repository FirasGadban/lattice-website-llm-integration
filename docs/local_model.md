# Run a local model

The chat can use a model on your own Windows PC instead of OpenRouter. The model runs in `llama-server` from [llama.cpp](https://github.com/ggml-org/llama.cpp), which has the same kind of API.

All commands are for PowerShell, on the PC that runs the model. You need no admin rights.

## 1. Check the graphics card

```powershell
nvidia-smi
```

"Driver Version" must be 580 or higher. No NVIDIA card? See [Without an NVIDIA card](#without-an-nvidia-card).

## 2. Download llama.cpp

```powershell
mkdir C:\llama -Force; cd C:\llama
curl.exe -L -o llama.zip https://github.com/ggml-org/llama.cpp/releases/download/b13837/llama-b13837-bin-win-cuda-13.5-x64.zip
curl.exe -L -o cuda.zip https://github.com/ggml-org/llama.cpp/releases/download/b13837/cudart-llama-bin-win-cuda-13.5-x64.zip
Expand-Archive llama.zip . -Force; Expand-Archive cuda.zip . -Force
```

`b13837` is the version that we tested. Newer ones are on the [releases page](https://github.com/ggml-org/llama.cpp/releases).

## 3. Start the server

```powershell
cd C:\llama
$env:LLAMA_CACHE = "C:\llama\models"
.\llama-server.exe -hf ggml-org/Muse-Glimmer-1.5-30B-GGUF:Q4_K_M --alias glimmer --jinja --no-mmproj --reasoning-effort low -ngl all -c 32768 --port 8099
```

The first start downloads the model (19 GB). The server is ready when it says that it is listening on `http://127.0.0.1:8099`. Leave the window open.

| Option | Why |
| --- | --- |
| `-hf` | The model to download and run |
| `--alias` | A short name for `LLM_MODEL` |
| `--jinja` | Makes tool calls work |
| `--no-mmproj` | Skips the part that reads images. The chat does not use images |
| `--reasoning-effort low` | The model thinks less, so it answers sooner |
| `-ngl all` | Puts the whole model on the graphics card |
| `-c 32768` | How much text the model can read at once, in tokens |

Do not add `--spec-type draft-dflash2`. It is faster, but there are open reports of [crashes on Windows](https://github.com/ggml-org/llama.cpp/issues/35476) and [wrong tool calls](https://github.com/ggml-org/llama.cpp/issues/35393) with it.

## 4. Test it

In a second PowerShell window:

```powershell
$body = '{"model":"glimmer","messages":[{"role":"user","content":"Say hello"}]}'
Invoke-RestMethod http://127.0.0.1:8099/v1/chat/completions -Method Post -ContentType "application/json" -Body $body | ConvertTo-Json -Depth 9
```

The answer is in `content`.

## 5. Test the tool calls

Copy `scripts/check_local_tools.py` to the PC. It needs Python 3.10 or newer, and nothing else.

```powershell
py check_local_tools.py
```

It sends seven kinds of request, five times each. It then prints how many were right, the speed and the graphics memory in use.

## 6. Use it in the project

Put these lines in `.env.local`, on the same PC as the model:

```
LLM_BASE_URL=http://127.0.0.1:8099/v1
LLM_MODEL=glimmer
LLM_API_KEY=none
LLM_TIMEOUT=300
```

Then these commands use the local model:

| Command | What it does |
| --- | --- |
| `python main.py` | The website, with the chat on the tool page |
| `python -m lattice_ai.chat` | A chat in the terminal |
| `python -m lattice_ai.check` | Scores 34 normal requests |
| `python -m lattice_ai.check_hard` | Scores 22 hard requests that need many tool calls |

To test the website's chat with the model, without the browser or the DLL:

```powershell
$env:LLM_LIVE = "1"; python -m pytest tests/test_lattice_ai_web.py --noconftest -v
```

With `python main.py` and `npm run dev` running, `npx playwright test chat` in `react_frontend` does the same in a browser.

Both checks send four requests at once, so start the server with `-c 65536` for them.

## Good to know

- **Remote Desktop:** disconnect when you leave. Signing out stops the server.
- **Other users:** anyone signed in to the PC can use the server while it runs. Other computers cannot reach it. Before you change that, set a password with `--api-key` and ask the people who manage the network.
- **Another model:** stop the server with Ctrl+C, then start it with another `-hf` and `--alias`.

## Without an NVIDIA card

We have not tested this part. Use the processor version and a smaller model (3 GB). It is much slower.

```powershell
mkdir C:\llama -Force; cd C:\llama
curl.exe -L -o llama.zip https://github.com/ggml-org/llama.cpp/releases/download/b13837/llama-b13837-bin-win-cpu-x64.zip
Expand-Archive llama.zip . -Force
$env:LLAMA_CACHE = "C:\llama\models"
.\llama-server.exe -hf ggml-org/Qwen3.5-4B-GGUF:Q4_K_M --alias qwen --jinja --no-mmproj -c 16384 --port 8099
```

## The model that we use

**Muse Glimmer 1.5 30B**, `ggml-org/Muse-Glimmer-1.5-30B-GGUF:Q4_K_M`. It got every basic tool call right, also in Hebrew. It is fast, it leaves about 11 GB of a 32 GB card free, and its license (Apache 2.0) allows free use.

Results of `check_local_tools.py` on an RTX 5090 with 32 GB. The memory includes everything else that was using the card.

| Model | Download | Speed | Graphics memory | Tool calls |
| --- | --- | --- | --- | --- |
| Muse Glimmer 1.5 30B, Q4_K_M | 19.2 GB | 79 tokens per second | 20.4 GB | 35 of 35 |
