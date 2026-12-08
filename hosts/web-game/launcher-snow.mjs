// Decorative launcher snow. It draws only while the launcher is visible and
// motion is allowed, and leaves the canvas blank otherwise.
const canvas = document.querySelector('#launch-screen .snowfall');
const screen = document.getElementById('launch-screen');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const context = canvas?.getContext('2d');

// One soft sprite, scaled per flake, keeps each frame to plain drawImage calls.
function flakeSprite() {
    const size = 64, sprite = document.createElement('canvas');
    sprite.width = sprite.height = size;
    const paint = sprite.getContext('2d');
    const glow = paint.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    glow.addColorStop(0, 'rgba(255,255,255,1)');
    glow.addColorStop(.35, 'rgba(250,253,255,.85)');
    glow.addColorStop(.7, 'rgba(236,246,255,.22)');
    glow.addColorStop(1, 'rgba(236,246,255,0)');
    paint.fillStyle = glow;
    paint.fillRect(0, 0, size, size);
    return sprite;
}

if (canvas && context && screen) {
    const sprite = flakeSprite();
    let width = 0, height = 0, scale = 1, flakes = [], frame = 0, last = 0, clock = 0;

    // Most flakes are small and distant; a few large, slow ones sit close to the viewer.
    function makeFlake(anywhere) {
        const depth = Math.random() ** 2.4;
        const radius = .7 + depth * 3.1;
        return {
            x: Math.random() * width,
            y: anywhere ? Math.random() * height : -radius * 4 - Math.random() * height * .2,
            radius,
            fall: 14 + depth * 46 + Math.random() * 10,
            sway: 6 + Math.random() * 18 * (.4 + depth),
            swaySpeed: .25 + Math.random() * .55,
            phase: Math.random() * Math.PI * 2,
            alpha: .28 + depth * .55 + Math.random() * .12,
            depth,
        };
    }

    function resize() {
        const box = canvas.getBoundingClientRect();
        scale = Math.min(devicePixelRatio || 1, 2);
        width = box.width;
        height = box.height;
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const count = Math.round(Math.min(170, Math.max(45, width * height / 9500)));
        while (flakes.length < count) flakes.push(makeFlake(true));
        flakes.length = count;
        for (const flake of flakes) if (flake.x > width) flake.x = Math.random() * width;
    }

    function draw(now) {
        frame = requestAnimationFrame(draw);
        const step = Math.min((now - (last || now)) / 1000, .05);
        last = now;
        clock += step;
        const wind = Math.sin(clock * .09) * 9 + Math.sin(clock * .023 + 1.3) * 5;
        context.setTransform(scale, 0, 0, scale, 0, 0);
        context.clearRect(0, 0, width, height);
        for (let i = 0; i < flakes.length; i++) {
            let flake = flakes[i];
            flake.y += flake.fall * step;
            flake.x += wind * (.35 + flake.depth) * step;
            const x = flake.x + Math.sin(clock * flake.swaySpeed + flake.phase) * flake.sway;
            if (flake.y - flake.radius * 4 > height) flake = flakes[i] = makeFlake(false);
            else if (x < -20) flake.x += width + 40;
            else if (x > width + 20) flake.x -= width + 40;
            const size = flake.radius * 4;
            context.globalAlpha = flake.alpha;
            context.drawImage(sprite, x - size / 2, flake.y - size / 2, size, size);
        }
        context.globalAlpha = 1;
    }

    function update() {
        const run = !screen.hidden && !document.hidden && !reducedMotion.matches;
        if (run === !!frame) return;
        canvas.toggleAttribute('data-active', run);
        if (run) {
            resize();
            last = 0;
            frame = requestAnimationFrame(draw);
        } else {
            cancelAnimationFrame(frame);
            frame = 0;
            context.setTransform(1, 0, 0, 1, 0, 0);
            context.clearRect(0, 0, canvas.width, canvas.height);
        }
    }

    new ResizeObserver(() => { if (frame) resize(); }).observe(canvas);
    new MutationObserver(update).observe(screen, { attributes: true, attributeFilter: ['hidden'] });
    document.addEventListener('visibilitychange', update);
    reducedMotion.addEventListener('change', update);
    update();
}
