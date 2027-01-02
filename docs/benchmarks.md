# Benchmarking your own models

Pick a use case and a difficulty, run any number of models on the same challenges, and get one ranking. It works with any OpenAI-compatible server, including LM Studio, Ollama, llama.cpp, vLLM and MLX.

```sh
npm run cli -- bench --type find-file --difficulty easy --count 50 --model my-finetune --model base-model
```

Each model gets a recording in `runs/`. To see the ranking again, open the **Leaderboard** tab or run `npm run cli -- rank runs/<first>.json runs/<second>.json`. To add a model later, run the same command with only the new model: the leaderboard puts it next to the others.

## Use cases and difficulty

| `--type` | What the model does | Easy | Medium | Hard |
| --- | --- | --- | --- | --- |
| `find-file` | Finds the one file that matches a description | 8 files, clear names | 30 files, must read them | 100 files, similar decoys |
| `sort-files` | Moves files into the right folders | 6 files | 12 files, must read them | 18 files, extra rules |
| `writing` | Writes an announcement that follows every rule | 4 rules | 8 rules | 13 rules |
| `image` | Answers a question about a picture | Counts shapes | Reads a price list | Adds up a receipt |
| `coding` | Fixes a bug; visible and hidden tests decide | 20 tasks: one mistake in a short function | 20 tasks: several cases that interact | 20 tasks: needs a different algorithm or careful state |

Start where your base model passes roughly half. If every model passes almost everything or almost nothing, the benchmark cannot tell them apart.

## Options

- `--count` (default 10) sets the number of challenges, up to 500. Coding has a fixed set of 20 per level and runs all of them unless you set a lower count.
- `--seed` (default 1) selects the challenges. It has no effect on coding. The same seed always gives the same ones. Use a new seed to check that a finetune has not just learned the old ones.
- `--attempts` repeats every challenge. More challenges are usually more informative than more attempts.
- `--base-url` is the server address. The default is LM Studio's, `http://localhost:1234/v1`. For Ollama use `http://localhost:11434/v1`. Other computers need HTTPS.
- `--temperature` is sent and recorded if you set it. Otherwise the server decides.
- `--timeout` is the limit for one reply in seconds (default 300). Use the same value for all models.
- `--trust-model-code` is required for coding, because it runs code the model wrote on your computer. Use it only in an environment without sensitive files.

If the server needs a key, set `AGENTBENCH_API_KEY`.

## Reading the ranking

- **Passed** counts challenges with every check met. The range next to it is an approximate 95% interval for more challenges of the same kind.
- **Score** gives partial credit, such as 7 of 8 writing rules.
- **Time** and **Tokens** are averages per challenge. Time includes generating replies, but not loading the model.
- **Behind first** means the gap is larger than chance explains. The test compares the models challenge by challenge and corrects for the number of models.
- **No clear difference** means the benchmark cannot separate them. It does not prove they are equal. A smaller, faster model in this group is a good candidate, and more challenges make the claim stronger.

With 10 challenges, only very large gaps show. Use 50 or more to compare similar models. Coding has 20 tasks per level, which shows large gaps. To separate similar models, add your own.

Run models with the machine otherwise idle. Time is only comparable on the same computer and server settings. Only runs with the same challenges, instructions and grading can be ranked together.

## Writing your own challenges

Describe them in a JSON file. [examples/my-tasks.json](../examples/my-tasks.json) is a complete example:

```sh
npm run cli -- bench --tasks examples/my-tasks.json --model my-finetune
```

Add `--difficulty easy` to run only the tasks with that level. Every task needs an `id`, a `type` and a `prompt`. `difficulty` defaults to `medium`, and `maxTurns` (default 20) limits the replies.

| Type | Also needs |
| --- | --- |
| `find-file` | `answer`: the path of the right file, or a list of accepted paths |
| `sort-files` | `locations`: the right folder for each file name |
| `writing` | `rules`: see below. They are added to the prompt |
| `image` | `image`: path to a PNG or JPEG, and `answer` |
| `coding` | `main.mjs` and `main.test.mjs` in `files`, and `hiddenTests` |

Give files as `files` (path and text) or as `folder`, a real folder relative to the JSON file. The folder is copied into memory, so a model can never change your files. Hidden files and links are skipped, and the limits are 5,000 files and 20 MB. **Anything a model reads is saved in the recording, so check before you share one.**

Writing rules: `{"kind": "words", "min": 20, "max": 60}`, `includes`, `excludes`, `starts-with` and `ends-with` with a `text`, `{"kind": "bullets", "count": 3}`, and `{"kind": "sentence-words", "max": 15}`.

## Adding coding tasks to the built-in set

Add a `Repair` to `easy.ts`, `medium.ts` or `hard.ts` in [src/bench/coding](../src/bench/coding). The prompt must state every behavior that the hidden tests check. Besides the broken module and both tests, each task has a full `solution` and a `shortcut`: a tempting fix that passes the visible tests but must fail the hidden ones. `tests/coding.test.ts` checks all of this by running them. Adding or changing a task gives the benchmark a new identity, so older runs are not ranked with newer ones.

Do not train on these tasks. A model that has seen them will score well without being better.

## What it does not measure

- **Writing quality.** Rules check whether instructions were followed, not whether the text is good.
- **Real photos.** Generated images are simple drawings and printed text. Add your own pictures as custom tasks.
- **Your exact data.** Generated files are short and synthetic. Custom tasks from your real use case are the best evidence.
- **Tool-calling formats.** Models reply with a JSON object in plain text. In coding tasks, they send the complete new `main.mjs` as a code block, so JSON escaping does not affect the score. A model tuned for another format may score lower here than in your app.

Replies that are not valid JSON use up a turn and the model is told why. A server that stays unreachable stops the run without saving that model, so its failures never count against the model. A reply that exceeds the time limit or the context counts as a failed challenge.
