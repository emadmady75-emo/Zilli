import assert from 'node:assert/strict';

const stageSelector = '.stage';
const ambientSelectors = ['.halo', '.orbit-ring:not(.inner)'];
const ambientNames = ['maredAuraBreathe', 'maredRingGlow'];

// Install before navigating. This reads committed React output in the test browser
// only; no probe code or profiling build is needed in the application.
export async function installStageProbe(context) {
  await context.addInitScript(selectors => {
    let output, phase, text, rendererId = 0;
    const state = window.__maredStageProbe = { commits: 0, renders: 0, samePhaseRenders: 0, motion: null };
    function findStage(fiber, node) {
      for (let child = fiber; child; child = child.sibling) {
        if (child.stateNode === node) return child;
        const found = findStage(child.child, node);
        if (found) return found;
      }
    }
    state.sampleMotion = (stage) => {
      const bars = [...stage.querySelectorAll('.stage-wave i')];
      const ringTransition = getComputedStyle(stage.querySelector('.orbit-ring-glow'));
      const animatedProperties = animation => [...new Set(animation?.effect.getKeyframes().flatMap(frame =>
        Object.keys(frame).filter(key => !['offset', 'computedOffset', 'easing', 'composite'].includes(key))) ?? [])].sort();
      return {
        ambient: selectors.map(selector => {
          const layer = stage.querySelector(selector);
          const animations = layer.getAnimations().filter(animation => animation instanceof CSSAnimation);
          const [animation] = animations;
          return {
            animation, animationName: animation?.animationName,
            count: animations.length,
            startTime: animation?.startTime,
            currentTime: animation?.currentTime,
            duration: animation?.effect.getTiming().duration,
            iterations: animation?.effect.getTiming().iterations,
            properties: animatedProperties(animation),
          };
        }),
        aura: [...stage.querySelectorAll('.aura-bed, .halo')].map(layer => {
          const { backgroundImage, filter, willChange } = getComputedStyle(layer);
          return { backgroundImage, filter, willChange };
        }),
        bars: bars.map(bar => bar.getAnimations().filter(animation => animation instanceof CSSAnimation).map(animation => ({
          duration: animation.effect.getTiming().duration,
          properties: animatedProperties(animation),
        }))),
        ringTransition: [ringTransition.transitionProperty, ringTransition.transitionDuration],
        layoutTransition: [getComputedStyle(stage).transitionProperty, getComputedStyle(stage).transitionDuration],
      };
    };
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      inject: () => ++rendererId,
      onCommitFiberRoot(_renderer, root) {
        const stage = document.querySelector('.stage');
        if (!stage) return;
        const fiber = findStage(root.current, stage);
        if (!fiber) return;
        // The section JSX produces a new props object each time the stage
        // renders, even when the resulting DOM attributes are all unchanged.
        // Reading the current tree excludes stale fibers and abandoned renders.
        const rendered = output !== fiber.memoizedProps;
        output = fiber.memoizedProps;
        state.commits++;
        if (rendered) state.renders++;
        const nextPhase = stage.dataset.phase;
        if (rendered && phase === nextPhase) state.samePhaseRenders++;
        const nextText = document.querySelector('.live-reply p')?.textContent;
        if (state.motion) {
          if (phase !== nextPhase) state.motion.phases.push({ phase: nextPhase, rendered, ...state.sampleMotion(stage) });
          if (phase === 'speaking' && phase === nextPhase && nextText && text !== nextText) {
            state.motion.textCommits++;
            if (rendered) state.motion.textRenders++;
          }
        }
        phase = nextPhase;
        text = nextText;
      },
    };
  }, ambientSelectors);
}

// Composer focus intentionally compacts the stage. Measure only the later edits.
export async function assertStageTextIsolation(page) {
  const input = page.locator('#message');
  await input.focus();
  await page.waitForFunction(() => document.querySelector('.stage')?.dataset.compact === 'true' && window.__maredStageProbe?.renders > 0);
  const previous = await input.inputValue();
  const counts = () => page.evaluate(() => {
    const { commits, samePhaseRenders } = window.__maredStageProbe;
    return { commits, samePhaseRenders };
  });
  const before = await counts();
  for (const value of ['Stage probe', 'Stage probe typing', previous]) {
    await input.fill(value);
    assert.equal(await input.inputValue(), value);
  }
  const after = await counts();
  assert.ok(after.commits - before.commits >= 2, 'Composer typing must produce React commits');
  assert.equal(after.samePhaseRenders - before.samePhaseRenders, 0, 'Composer text must not render CompanionStage while its phase is unchanged');
}

export async function assertStageReducedMotion(page) {
  const styles = await page.locator(stageSelector).evaluate(stage => {
    const layers = [...stage.querySelectorAll('.halo, .orbit-ring-glow .orbit-ring, .avatar-frame, .av-eyes')];
    return {
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
      explicit: stage.dataset.reducedMotion,
      animations: layers.map(layer => layer.getAnimations()[0]?.effect.getTiming().duration),
      transition: getComputedStyle(stage.querySelector('.orbit-ring-glow')).transitionProperty,
    };
  });
  assert.deepEqual(styles, { reduced: true, explicit: 'false', animations: [6500,6500,5000,5300], transition: 'none' });
}

// Check the running presentation, not just the presence of keyframe declarations.
export async function assertStageAmbientMotion(page) {
  const stage = page.locator(stageSelector);
  const initial = await stage.evaluate((node, selectors) => ({
    reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
    layers: selectors.map(selector => {
      const layer = node.querySelector(selector);
      const { animationName, animationDuration, animationTimingFunction, transform, opacity } = getComputedStyle(layer);
      return { animationName, animationDuration, animationTimingFunction, transform, opacity: Number(opacity),
        running: layer.getAnimations().some(animation => animation instanceof CSSAnimation && animation.playState === 'running') };
    }),
  }), ambientSelectors);
  assert.equal(initial.reduced, false, 'Ambient motion must be measured with ordinary motion settings');
  for (const [index, layer] of initial.layers.entries()) {
    assert.deepEqual(
      [layer.animationName, layer.animationDuration, layer.animationTimingFunction, layer.running],
      [ambientNames[index], '6.5s', 'ease-in-out', true],
      `${ambientSelectors[index]} computed motion: ${JSON.stringify(layer)}`,
    );
  }
  await page.waitForFunction(({ stageSelector, selectors, layers }) => {
    const stage = document.querySelector(stageSelector);
    return selectors.every((selector, index) => {
      const style = getComputedStyle(stage.querySelector(selector));
      return style.transform !== layers[index].transform && Math.abs(Number(style.opacity) - layers[index].opacity) >= .025;
    });
  }, { stageSelector, selectors: ambientSelectors, layers: initial.layers }, { timeout: 4000 });
}

// Arm while expanded and idle in no-preference motion, then call the returned
// assertion after the synthetic stream has completed. Samples are taken at
// React commits, so a short intermediate phase cannot evade the assertion.
export async function watchStageMotion(page) {
  const stage = page.locator(stageSelector);
  await page.locator('.stage[data-phase=idle][data-compact=false]').waitFor();
  await assertStageAmbientMotion(page);
  const baseline = await stage.evaluate(node => {
    const probe = window.__maredStageProbe;
    const sample = probe.sampleMotion(node);
    probe.motion = { phases: [{ phase: 'idle', ...sample }], textCommits: 0, textRenders: 0 };
    return { ...sample, ambient: sample.ambient.map(({ animation, ...motion }) => motion) };
  });
  assert.deepEqual(baseline.ringTransition, ['opacity', '0.7s'], 'The ring phase emphasis must transition only opacity over 700ms');
  const mobile = await page.evaluate(() => matchMedia('(max-width: 1023px)').matches);
  if (mobile) assert.deepEqual(baseline.layoutTransition, ['block-size','0.2s'], 'only the mobile stage height transitions');
  else assert.equal(baseline.layoutTransition[1], '0s', 'the desktop stage does not animate layout');
  assert.equal(baseline.aura.length, 2);
  for (const layer of baseline.aura) {
    assert.match(layer.backgroundImage, /^radial-gradient\(/);
    assert.equal(layer.filter, 'none');
    assert.equal(layer.willChange, 'transform, opacity');
  }
  return async () => {
    const { samples, textCommits, textRenders } = await stage.evaluate(() => {
      const probe = window.__maredStageProbe;
      const { phases, textCommits, textRenders } = probe.motion;
      probe.motion = null;
      const [baseline] = phases;
      return {
        samples: phases.map(({ ambient, ...styles }) => ({
          ...styles, ambient: ambient.map(({ animation, startTime, ...motion }, index) => ({
            ...motion, sameAnimation: animation === baseline.ambient[index].animation,
            sameStart: startTime === baseline.ambient[index].startTime,
          })),
        })),
        textCommits, textRenders,
      };
    });
    assert.deepEqual(samples.map(sample => sample.phase), ['idle', 'thinking', 'speaking', 'idle']);
    for (const [index, sample] of samples.entries()) {
      for (const [layer, motion] of sample.ambient.entries()) {
        const name = ambientNames[layer];
        assert.ok(motion.sameAnimation && motion.sameStart, `${name} must not restart in ${sample.phase}`);
        assert.equal(motion.animationName, name);
        assert.equal(motion.count, 1);
        assert.equal(motion.duration, 6500);
        assert.equal(motion.iterations, Infinity);
        assert.deepEqual(motion.properties, ['opacity', 'transform']);
        if (index > 0) assert.ok(motion.currentTime >= samples[index - 1].ambient[layer].currentTime, `${name} must not rewind`);
        if (index === samples.length - 1) assert.ok(motion.currentTime > samples[0].ambient[layer].currentTime, `${name} must advance during the reply`);
      }
      assert.deepEqual(sample.aura, baseline.aura, 'The aura gradients must not change for phase or mood');
      assert.deepEqual(sample.bars, Array.from({ length: 5 }, () => sample.phase === 'idle' ? [] : [{ duration: 1600, properties: ['transform'] }]));
      if (index === 0) continue;
      assert.equal(sample.rendered, true, 'The React probe must see real stage phase renders');
    }
    assert.ok(textCommits >= 1, 'The fixture must show at least one speaking-to-speaking text commit');
    assert.equal(textRenders, 0, 'Streamed text with unchanged phase must not render CompanionStage');
  };
}
