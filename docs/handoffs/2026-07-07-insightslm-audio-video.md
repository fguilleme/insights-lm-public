# Handoff InsightsLM — audio/podcast + vidéo illustrée — 2026-07-07

## Résumé court
Les changements récents améliorent InsightsLM sur trois axes :

1. Vidéo illustrée : FAL par défaut, choix de modèle image, régénération immédiate par slide, remix MP4 sans relancer audio/images, proxy Supabase corrigé, statut vidéo strict et durée MP4 alignée sur l'audio.
2. Audio/podcast : voix plus stables, preview voix, script français obligatoire, nettoyage des consignes méta, garde-fou contre anglais, ordre narratif/chronologique renforcé.
3. UI : sélecteur du modèle texte pour générer le script audio/podcast, séparé du choix de voix TTS.

Aucun secret ni token signé ne doit être committé. Les URLs Supabase signées doivent rester redacted si elles apparaissent dans des notes.

## Dépôts concernés

### Repo public source
`/home/francois/projects/insightslm-local/insights-lm-public`

Fichiers modifiés principaux :
- `src/components/notebook/StudioSidebar.tsx`
- `src/hooks/useAudioOverview.tsx`
- `src/hooks/useVideoOverview.tsx`
- `supabase/functions/generate-audio-overview/index.ts`
- `supabase/functions/generate-video-overview/index.ts`
- `n8n/InsightsLM___Podcast_Generation.json`
- `scripts/insightslm-illustrated-video-service.py`

### Repo package compose
`/home/francois/projects/insightslm-local/local-ai-packaged`

Fichier modifié :
- `docker-compose.yml`

But : connecter `insightslm` au réseau Docker `localai_default` via réseau externe `supabase_backend` pour que nginx puisse proxifier `/supabase/` vers `supabase-kong:8000`.

### Sous-repo package frontend/runtime
`/home/francois/projects/insightslm-local/local-ai-packaged/insights-lm-local-package`

Copies package synchronisées :
- `Dockerfile`
- `frontend-source/src/components/notebook/StudioSidebar.tsx`
- `frontend-source/src/hooks/useAudioOverview.tsx`
- `frontend-source/src/hooks/useVideoOverview.tsx`
- `frontend-source/supabase/functions/generate-audio-overview/index.ts`
- `frontend-source/supabase/functions/generate-video-overview/index.ts`
- `frontend-source/n8n/InsightsLM___Podcast_Generation.json`
- `frontend-source/scripts/insightslm-illustrated-video-service.py`
- `supabase-functions/generate-audio-overview/index.ts`
- migrations vidéo/storage si encore non suivies dans ce sous-repo

## État déployé et vérifié

Services/conteneurs vérifiés récemment :
- `insightslm-video.service` actif, health `/health` OK.
- `insightslm` rebuilt/recreated et actif.
- `n8n` redémarré après import workflow.
- `supabase-edge-functions` redémarré et healthy.

Vérifications faites :
- `npm run build` OK dans `insights-lm-public`.
- Frontend bundle contient `Modèle texte`.
- Workflow n8n exporté depuis l'instance active :
  - workflow `InsightsLM - Podcast Generation`
  - ID `W0YFlfO8W9mO09wb`
  - `active: true`
  - node `Ollama Model` utilise maintenant `text_model` avec allowlist.
  - prompt contient la règle chronologique.
- Edge runtime chargé contient `text_model` et `allowedTextModels`.
- Vidéo test historique après correction durée : format/vidéo environ `172.166667s`, audio environ `172.160000s`, MP4 accessible HTTP 206.

## Changements audio/podcast importants

### Sélecteur modèle texte
Ajout UI dans `Résumé audio` :
- `qwythos:9b-q4` par défaut
- `qwen3.6-uncensored-tools:latest`
- `qwen3:8b-q4_K_M`
- `gemma4-uncensored:latest`
- `brianmatzelle/qwen3-coder-heretic:30b`

Propagation :
UI → `useAudioOverview.tsx` → Edge Function `generate-audio-overview` → webhook n8n champ `text_model` → node `Ollama Model`.

Allowlist côté Edge Function et côté workflow n8n. Fallback : `qwythos:9b-q4`.

### Ordre narratif
Le prompt podcast force maintenant :
- contexte/origines/début de l'histoire au début ;
- étapes/tensions/transformation au milieu ;
- conséquences/héritage/conclusion à la fin ;
- interdiction de placer le début de l'histoire en conclusion.

Important : le bug signalé par François n'était pas forcément une répétition textuelle exacte ; c'était parfois un problème d'ordre narratif où le début de l'histoire apparaissait à la fin.

### Nettoyage script
Le node `Clean Podcast Script` contient :
- nettoyage des consignes méta/prompt remnants ;
- garde-fou anglais via `assertMostlyFrench` ;
- stabilisation TTS payload : `temperature: 0.15`, `top_p: 0.8`, `seed: 42` ;
- filtre `removeRestartedOpening` contre redémarrage de l'introduction en fin de script.

## Changements vidéo illustrée importants

- Provider image par défaut orienté FAL.
- Modèles FAL : `flux-schnell`, `flux-dev`, `nano-banana`.
- Génération initiale et régénération slide propagent `imageModel` / `image_model`.
- Régénération slide immédiate en background, plus seulement statut `pending_regeneration`.
- Panneau régénération slide : style, format paysage/portrait, provider, modèle FAL, steps.
- Slides stockent `style`, `aspect`, `image_provider`, `image_model`, `image_steps`.
- Description image réécrite avec style/format propres.
- Panneau vidéo global verrouillé dès que des assets existent.
- Bouton destructif `Remettre à zéro images + vidéo`.
- Bouton `Sauvegarder la vidéo`.
- Endpoint `/v1/video/remix` reconstruit le MP4 depuis audio + images existants sans relancer audio/images.
- Assemblage MP4 mesure la durée audio réelle avec `ffprobe`, répartit les images sur cette durée et force `ffmpeg -t`, évitant une vidéo plus longue que l'audio.
- Upload vidéo strict : pas de statut `completed` si upload/signature/update DB échoue.

## Proxy / réseau

Dans le package Docker/nginx :
- `/video-api/` vers service vidéo local.
- `/tts-api/` vers TTS proxy.
- `/supabase/` vers `http://supabase-kong:8000`.
- `index.html` en no-store pour éviter vieux JS.

Dans compose :
- `insightslm` connecté au réseau externe `localai_default` nommé `supabase_backend`.

## Points de vigilance

- Ne pas committer `scripts/__pycache__/`.
- Ne pas committer `.env`, volumes Docker/Supabase, logs, médias générés, DB, clés FAL/Supabase/n8n/Ollama.
- Les occurrences `Authorization`, `apikey`, `SERVICE_ROLE_KEY` vues dans le diff sont du code qui lit les variables d'environnement, pas des valeurs littérales.
- Le test FAL réel multi-modèle complet (`flux-dev`, `nano-banana`) n'a pas été confirmé de bout en bout dans ce handoff.
- Le patch “descriptions très précises contexte historique” avait été amorcé dans le service vidéo : vérifier `_generate_english_visual_descriptions` et `_sanitize_image_prompt` avant de considérer ce point totalement fini.

## Commandes utiles

Build frontend source :
```bash
cd /home/francois/projects/insightslm-local/insights-lm-public
npm run build
```

Déployer workflow n8n :
```bash
docker cp /home/francois/projects/insightslm-local/insights-lm-public/n8n/InsightsLM___Podcast_Generation.json n8n:/tmp/InsightsLM___Podcast_Generation.json
docker exec n8n n8n import:workflow --input=/tmp/InsightsLM___Podcast_Generation.json
docker exec n8n n8n update:workflow --id=W0YFlfO8W9mO09wb --active=true
docker restart n8n
```

Déployer Edge Function audio live :
```bash
install -m 0644 /home/francois/projects/insightslm-local/insights-lm-public/supabase/functions/generate-audio-overview/index.ts \
  /home/francois/projects/insightslm-local/local-ai-packaged/supabase/docker/volumes/functions/generate-audio-overview/index.ts
docker restart supabase-edge-functions
```

Rebuild frontend package :
```bash
cd /home/francois/projects/insightslm-local/local-ai-packaged
docker compose build --no-cache insightslm
docker compose up -d --force-recreate insightslm
```

Vérifier workflow actif :
```bash
docker exec n8n n8n export:workflow --id=W0YFlfO8W9mO09wb --output=/tmp/podcast-export.json
```

Vérifier services :
```bash
systemctl --user is-active insightslm-video.service
curl -fsS http://127.0.0.1:15005/health
docker ps --format '{{.Names}} {{.Status}}' | grep -E '^(insightslm|n8n|supabase-edge-functions|supabase-kong) '
```

## Prochaine reprise conseillée

1. Finaliser/valider le point descriptions image historiques : exiger des prompts image avec dates, lieux, objets, uniformes/vêtements, architecture, cartes/inscriptions/artefacts si pertinent.
2. Tester une génération audio sur un sujet historique avec 2 modèles texte différents et vérifier que le début de l'histoire est bien au début.
3. Tester FAL `flux-dev` et `nano-banana` en vrai si quota/clé OK.
4. Si tout est stable, pousser les commits vers le remote `mine` si François le demande explicitement.
