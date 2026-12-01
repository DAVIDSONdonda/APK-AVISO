import React, { useEffect, useRef, useState } from 'react';
import {
  NativeModules,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';

const { BotAccessibilityModule } = NativeModules;

const DEFAULT_CONFIG = {
  targetPackage: 'com.example.targetapp',
  youtubePackage: 'com.google.android.youtube',
  defaultWaitAttente: 15,
  infineClickDelayMs: 500,
  inactivitySwipeDelaySec: 6,
  maxInutileSwipes: 2,
  aboveTargetPx: 8,
  ytPollIntervalMs: 250,
  ytOpenTimeoutSec: 10,
  ytExtraSafetyMarginSec: 45,
  selectors: {
    infinie: 'resourceId=com.app:id/btn_infini',
    attente: 'textContains=сек',
    autre: 'textContains=Смотреть',
  },
};

function parseSelectorLine(line) {
  if (!line || !line.includes('=')) return null;
  const idx = line.indexOf('=');
  const key = line.slice(0, idx).trim();
  const val = line.slice(idx + 1).trim();
  if (!key || !val) return null;
  return { key, val };
}

function parseTimerSecondsFromText(rawText) {
  if (!rawText) return null;
  const s = String(rawText).replace(/\u00a0/g, ' ').trim();
  if (!s) return null;

  const clockMatch = s.match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/);
  if (clockMatch) {
    if (clockMatch[3] !== undefined) {
      const sec =
        parseInt(clockMatch[1], 10) * 3600 +
        parseInt(clockMatch[2], 10) * 60 +
        parseInt(clockMatch[3], 10);
      return sec > 0 ? sec : null;
    }
    const sec = parseInt(clockMatch[1], 10) * 60 + parseInt(clockMatch[2], 10);
    return sec > 0 ? sec : null;
  }

  const unitMatch = s.match(
    /\b(\d+(?:[.,]\d+)?)\s*(сек|секунд|секунды|s|sec|secs|seconde|secondes|min|mins|minute|minutes|m|h|hr|hrs|heure|heures)\b/i
  );
  if (unitMatch) {
    const num = parseFloat(unitMatch[1].replace(',', '.'));
    const unit = unitMatch[2].toLowerCase();
    let mult = 1;
    if (['h', 'hr', 'hrs', 'heure', 'heures'].includes(unit)) mult = 3600;
    else if (['min', 'mins', 'minute', 'minutes', 'm'].includes(unit)) mult = 60;
    const val = Math.round(num * mult);
    return val > 0 ? val : null;
  }

  return null;
}

export default function App() {
  const [serviceEnabled, setServiceEnabled] = useState(false);
  const [running, setRunning] = useState(false);
  const [attenteEnCours, setAttenteEnCours] = useState(false);
  const [targetPackage, setTargetPackage] = useState(DEFAULT_CONFIG.targetPackage);
  const [infineSelector, setInfineSelector] = useState(DEFAULT_CONFIG.selectors.infinie);
  const [attenteSelector, setAttenteSelector] = useState(DEFAULT_CONFIG.selectors.attente);
  const [autreSelector, setAutreSelector] = useState(DEFAULT_CONFIG.selectors.autre);
  const [activePkg, setActivePkg] = useState('—');
  const [currentTimerReq, setCurrentTimerReq] = useState(DEFAULT_CONFIG.defaultWaitAttente);
  const [uselessSwipes, setUselessSwipes] = useState(0);
  const [logs, setLogs] = useState([
    '[INIT] Mode AccessibilityService (extraction timer + YT) chargé.',
  ]);

  const loopRef = useRef(null);
  const ytPollRef = useRef(null);
  const lastActivityRef = useRef(Date.now());
  const uselessSwipesRef = useRef(0);
  const attenteActiveRef = useRef(false);

  const appendLog = (msg) => {
    const stamp = new Date().toLocaleTimeString('fr-FR', { hour12: false });
    setLogs((prev) => [`[${stamp}] ${msg}`, ...prev.slice(0, 79)]);
  };

  const refreshServiceStatus = async () => {
    if (!BotAccessibilityModule?.isServiceEnabled) {
      setServiceEnabled(false);
      return;
    }
    try {
      const enabled = await BotAccessibilityModule.isServiceEnabled();
      setServiceEnabled(Boolean(enabled));
      if (enabled && BotAccessibilityModule.getActivePackage) {
        const pkg = await BotAccessibilityModule.getActivePackage();
        setActivePkg(pkg || 'inconnu');
      }
    } catch (e) {
      appendLog(`[ERREUR] Vérification service : ${e?.message || e}`);
    }
  };

  useEffect(() => {
    refreshServiceStatus();
    const id = setInterval(refreshServiceStatus, 2500);
    return () => clearInterval(id);
  }, []);

  const stopYtWatch = () => {
    if (ytPollRef.current) {
      clearInterval(ytPollRef.current);
      ytPollRef.current = null;
    }
  };

  useEffect(() => () => stopYtWatch(), []);

  const clickBoundsAbove = async (bounds, label) => {
    if (!bounds || !BotAccessibilityModule?.clickPoint) return false;
    const cx = (bounds.left + bounds.right) / 2;
    const cy = Math.max(1, bounds.top - DEFAULT_CONFIG.aboveTargetPx);
    const ok = await BotAccessibilityModule.clickPoint(cx, cy);
    if (ok) {
      appendLog(`[CLICK] ${label} (${Math.round(cx)},${Math.round(cy)})`);
    }
    return Boolean(ok);
  };

  const finishCycleAndReturn = async (reasonMsg) => {
    stopYtWatch();
    if (reasonMsg) {
      appendLog(reasonMsg);
    }
    if (targetPackage && BotAccessibilityModule?.launchPackage) {
      await BotAccessibilityModule.launchPackage(targetPackage.trim());
      appendLog(`[RETOUR-APP] Retour direct vers ${targetPackage.trim()}`);
    }
    attenteActiveRef.current = false;
    setAttenteEnCours(false);
    lastActivityRef.current = Date.now();
  };

  const startYouTubeTimerCycle = (timerRequis) => {
    stopYtWatch();
    const targetSec = Math.max(1, parseInt(timerRequis, 10) || DEFAULT_CONFIG.defaultWaitAttente);
    setCurrentTimerReq(targetSec);
    appendLog(`[YT-TIMER] timer_requis = ${targetSec}s (écoute YouTube / bouton autre)`);

    const t0 = Date.now();
    let ytSeenAt = null;
    let autreClicked = false;
    const maxTotalMs =
      Math.max(
        targetSec + DEFAULT_CONFIG.ytExtraSafetyMarginSec,
        DEFAULT_CONFIG.ytOpenTimeoutSec + targetSec + 20
      ) * 1000;

    ytPollRef.current = setInterval(async () => {
      if (!BotAccessibilityModule) return;
      const now = Date.now();

      try {
        if (now - t0 >= maxTotalMs) {
          await finishCycleAndReturn(`[YT-TIMER] Timeout sécurité atteint → fin`);
          return;
        }

        if (!autreClicked && autreSelector) {
          const parsedAutre = parseSelectorLine(autreSelector);
          if (parsedAutre) {
            const bAutre = await BotAccessibilityModule.findSelectorBounds(
              parsedAutre.key,
              parsedAutre.val
            );
            if (bAutre) {
              autreClicked = true;
              uselessSwipesRef.current = 0;
              setUselessSwipes(0);
              await clickBoundsAbove(bAutre, 'autre');
              appendLog(`[AUTRE] Cliqué → conservation timer_requis = ${targetSec}s`);
            }
          }
        }

        const ytActive = BotAccessibilityModule.isYouTubeActive
          ? await BotAccessibilityModule.isYouTubeActive(DEFAULT_CONFIG.youtubePackage)
          : false;

        if (ytActive) {
          if (ytSeenAt === null) {
            ytSeenAt = now;
            setActivePkg(DEFAULT_CONFIG.youtubePackage);
            appendLog(`[YT-TIMER] YouTube détecté → objectif ${targetSec}s`);
          }

          const vidSec = BotAccessibilityModule.getYouTubeElapsedSeconds
            ? await BotAccessibilityModule.getYouTubeElapsedSeconds(DEFAULT_CONFIG.youtubePackage)
            : -1;

          if (vidSec >= targetSec) {
            await finishCycleAndReturn(
              `[YT-TIMER] Objectif atteint (${vidSec}s >= ${targetSec}s)`
            );
            return;
          }

          const elapsedOnYtSec = (now - ytSeenAt) / 1000;
          if (
            vidSec < 0 &&
            elapsedOnYtSec >= DEFAULT_CONFIG.ytOpenTimeoutSec + targetSec
          ) {
            await finishCycleAndReturn(
              `[YT-TIMER] Fallback délai écoulé sur YouTube (${targetSec}s)`
            );
            return;
          }
        } else {
          const elapsedTotalSec = (now - t0) / 1000;
          if (elapsedTotalSec >= DEFAULT_CONFIG.ytOpenTimeoutSec + targetSec) {
            await finishCycleAndReturn(
              `[YT-TIMER] YouTube non détecté, fin après ${targetSec}s`
            );
          }
        }
      } catch (e) {
        appendLog(`[ERREUR YT-TIMER] ${e?.message || e}`);
      }
    }, DEFAULT_CONFIG.ytPollIntervalMs);
  };

  useEffect(() => {
    if (!running) {
      if (loopRef.current) {
        clearInterval(loopRef.current);
        loopRef.current = null;
      }
      stopYtWatch();
      attenteActiveRef.current = false;
      setAttenteEnCours(false);
      return;
    }

    lastActivityRef.current = Date.now();
    appendLog(`[START] Boucle active → cible: ${targetPackage}`);

    loopRef.current = setInterval(async () => {
      if (!BotAccessibilityModule || attenteActiveRef.current) return;

      try {
        const enabled = await BotAccessibilityModule.isServiceEnabled();
        setServiceEnabled(Boolean(enabled));
        if (!enabled) return;

        const curPkg = await BotAccessibilityModule.getActivePackage();
        if (curPkg) setActivePkg(curPkg);

        const infParsed = parseSelectorLine(infineSelector);
        if (infParsed) {
          const bInf = await BotAccessibilityModule.findSelectorBounds(infParsed.key, infParsed.val);
          if (bInf) {
            await clickBoundsAbove(bInf, 'infinie');
            uselessSwipesRef.current = 0;
            setUselessSwipes(0);
            lastActivityRef.current = Date.now();
            await new Promise((r) => setTimeout(r, DEFAULT_CONFIG.infineClickDelayMs));
            return;
          }
        }

        const attParsed = parseSelectorLine(attenteSelector);
        if (attParsed) {
          const bAtt = await BotAccessibilityModule.findSelectorBounds(attParsed.key, attParsed.val);
          if (bAtt) {
            let extractedSec = -1;
            if (BotAccessibilityModule.extractTimerNearBounds) {
              extractedSec = await BotAccessibilityModule.extractTimerNearBounds(
                bAtt.left,
                bAtt.top,
                bAtt.right,
                bAtt.bottom
              );
            }
            const fallbackFromSelector = parseTimerSecondsFromText(attParsed.val);
            const timerRequis =
              extractedSec > 0
                ? extractedSec
                : fallbackFromSelector || DEFAULT_CONFIG.defaultWaitAttente;

            attenteActiveRef.current = true;
            setAttenteEnCours(true);
            uselessSwipesRef.current = 0;
            setUselessSwipes(0);

            await clickBoundsAbove(bAtt, 'attente');
            appendLog(
              `[TIMER-TÂCHE] ${timerRequis}s (${extractedSec > 0 ? 'extrait à côté de la tâche' : 'fallback'})`
            );
            startYouTubeTimerCycle(timerRequis);
            return;
          }
        }

        const idleSec = (Date.now() - lastActivityRef.current) / 1000;
        if (idleSec >= DEFAULT_CONFIG.inactivitySwipeDelaySec) {
          await BotAccessibilityModule.swipeUp();
          uselessSwipesRef.current += 1;
          setUselessSwipes(uselessSwipesRef.current);
          lastActivityRef.current = Date.now();
          appendLog(`[SWIPE] Inactivité ${idleSec.toFixed(1)}s → swipe #${uselessSwipesRef.current}`);

          if (uselessSwipesRef.current >= DEFAULT_CONFIG.maxInutileSwipes) {
            uselessSwipesRef.current = 0;
            setUselessSwipes(0);
            if (targetPackage && BotAccessibilityModule.launchPackage) {
              await BotAccessibilityModule.launchPackage(targetPackage.trim());
              appendLog(`[REFRESH-APP] Relance ${targetPackage.trim()}`);
            }
          }
        }
      } catch (e) {
        appendLog(`[ERREUR BOUCLE] ${e?.message || e}`);
      }
    }, 650);

    return () => {
      if (loopRef.current) {
        clearInterval(loopRef.current);
        loopRef.current = null;
      }
    };
  }, [running, targetPackage, infineSelector, attenteSelector, autreSelector]);

  const openSettings = async () => {
    if (!BotAccessibilityModule?.openAccessibilitySettings) {
      appendLog('[INFO] Module natif non chargé (nécessite un build APK natif).');
      return;
    }
    await BotAccessibilityModule.openAccessibilitySettings();
    appendLog('[SETTINGS] Ouverture des paramètres Accessibilité Android');
  };

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={styles.container}>
        <Text style={styles.title}>BOT AccessibilityService — APK</Text>
        <Text style={styles.subtitle}>
          Service : {serviceEnabled ? 'ACTIF' : 'INACTIF'} | Package : {activePkg}
        </Text>

        <View style={styles.card}>
          <Text style={styles.label}>Package cible (retour direct)</Text>
          <TextInput
            style={styles.input}
            value={targetPackage}
            onChangeText={setTargetPackage}
            placeholder="com.exemple.app"
            placeholderTextColor="#64748b"
          />

          <Text style={styles.label}>Sélecteur infinie</Text>
          <TextInput
            style={styles.input}
            value={infineSelector}
            onChangeText={setInfineSelector}
            placeholder="resourceId=..."
            placeholderTextColor="#64748b"
          />

          <Text style={styles.label}>Sélecteur attente</Text>
          <TextInput
            style={styles.input}
            value={attenteSelector}
            onChangeText={setAttenteSelector}
            placeholder="textContains=сек"
            placeholderTextColor="#64748b"
          />

          <Text style={styles.label}>Sélecteur autre (bouton intermédiaire YT)</Text>
          <TextInput
            style={styles.input}
            value={autreSelector}
            onChangeText={setAutreSelector}
            placeholder="textContains=..."
            placeholderTextColor="#64748b"
          />

          <Text style={styles.meta}>
            timer_requis : {currentTimerReq}s | État : {attenteEnCours ? 'Minuteur/YT' : 'Écoute'} | Swipes : {uselessSwipes}
          </Text>
        </View>

        <View style={styles.row}>
          <TouchableOpacity style={[styles.btn, styles.btnSecondary]} onPress={openSettings}>
            <Text style={styles.btnText}>Activer Accessibilité</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[styles.btn, running ? styles.btnStop : styles.btnStart]}
            onPress={() => setRunning((r) => !r)}
          >
            <Text style={styles.btnText}>{running ? 'Arrêter' : 'Démarrer'}</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.card}>
          <Text style={styles.label}>Journal d'exécution</Text>
          {logs.map((line, idx) => (
            <Text key={idx} style={styles.logLine}>
              {line}
            </Text>
          ))}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: '#0f172a',
  },
  container: {
    padding: 16,
    gap: 12,
  },
  title: {
    color: '#f8fafc',
    fontSize: 20,
    fontWeight: '700',
  },
  subtitle: {
    color: '#94a3b8',
    fontSize: 13,
  },
  card: {
    backgroundColor: '#1e293b',
    borderRadius: 12,
    padding: 14,
    gap: 8,
  },
  label: {
    color: '#e2e8f0',
    fontSize: 13,
    fontWeight: '600',
  },
  input: {
    backgroundColor: '#0f172a',
    color: '#f8fafc',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  meta: {
    color: '#38bdf8',
    fontSize: 12,
  },
  row: {
    flexDirection: 'row',
    gap: 10,
  },
  btn: {
    flex: 1,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 10,
    alignItems: 'center',
  },
  btnStart: {
    backgroundColor: '#16a34a',
  },
  btnStop: {
    backgroundColor: '#dc2626',
  },
  btnSecondary: {
    backgroundColor: '#2563eb',
  },
  btnText: {
    color: '#ffffff',
    fontWeight: '700',
    fontSize: 14,
  },
  logLine: {
    color: '#cbd5e1',
    fontSize: 12,
    fontFamily: 'monospace',
  },
});
