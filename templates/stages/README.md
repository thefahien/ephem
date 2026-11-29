Pipelines with ordered steps: build → test → deploy, extract → OCR → upload, prepare → render → deliver. One row per stage with status icon, note, progress bar and duration.
State: {"stages":[{"name","status":"pending|running|done|failed|skipped","note","progress":0-1 or 0-100,"started":ms,"ended":ms}]}. Goal example: --goal "count(stages,'status','done') == len(stages)".
