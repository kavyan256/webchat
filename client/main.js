const canvas = document.getElementById('mycanvas');
const ctx = canvas.getContext('2d');
ctx.imageSmoothingEnabled = false; // keep pixel art crisp when scaled

//game variables
let x=100;
const size = 96;
const speed = 200;
const wallThickness = 20;
const y = 300; // fixed vertical position: side-scrolling movement only

// Mana Seed Character Base (char_a_p1) sprite sheet: 512x512, 8x8 grid of 64x64 frames.
// Rows 0-3: standing frames facing down/left/right/up (col 0 of each row).
// Rows 4-7: walk cycle facing down/left/right/up, 6 walk frames (cols 0-5) + 2 run frames (cols 6-7).
const spriteSheet = new Image();
spriteSheet.src = 'assets/sprites/char_a_p1_0bas_humn_v01.png';
const FRAME_SIZE = 64;
const DIR_ROW = { down: 0, up: 1, left: 3, right: 2 };
const WALK_FRAME_COUNT = 6;
const WALK_FRAME_TIME = 135; // ms per walk frame, per the asset's animation timing guide

let facing = 'right';
let walkFrame = 0;
let walkTimer = 0;

//draw game
function drawGame() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    //walls
    ctx.fillStyle = 'gray';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    //floor
    ctx.fillStyle = 'lightgray';
    ctx.fillRect(wallThickness, wallThickness, canvas.width - 2 * wallThickness, canvas.height - 2 * wallThickness);

    //player
    if (spriteSheet.complete && spriteSheet.naturalWidth > 0) {
        const isMoving = keys['arrowright'] || keys['d'] || keys['arrowleft'] || keys['a'];
        const row = DIR_ROW[facing];
        const col = isMoving ? walkFrame : 0; // frame 0 of the stand row when idle
        const srcY = (isMoving ? row + 4 : row) * FRAME_SIZE;
        const srcX = col * FRAME_SIZE;
        ctx.drawImage(spriteSheet, srcX, srcY, FRAME_SIZE, FRAME_SIZE, x, y, size, size);
    } else {
        ctx.fillStyle = 'blue';
        ctx.fillRect(x, y, size, size);
    }
}

const keys = {}; //to store the state of keys

//event listeners to capture key presses
window.addEventListener('keydown', (e) => {
    keys[e.key.toLowerCase()] = true;
});

window.addEventListener('keyup', (e) => {
    keys[e.key.toLowerCase()] = false;
});

//game loop
let lastTime = 0;
function gameLoop(timestamp) {
    const deltaTime = Math.min(timestamp - lastTime, 100);
    lastTime = timestamp;

    //update position based on keys pressed
    const deltaSeconds = deltaTime / 1000;
    const moveX = (keys['arrowright'] || keys['d'] ? 1 : 0) - (keys['arrowleft'] || keys['a'] ? 1 : 0);
    x += moveX * speed * deltaSeconds;

    //keep the player inside the room walls
    x = Math.max(wallThickness, Math.min(x, canvas.width - wallThickness - size));

    //update facing direction and walk animation
    if (moveX > 0) facing = 'right';
    else if (moveX < 0) facing = 'left';

    if (moveX !== 0) {
        walkTimer += deltaTime;
        while (walkTimer >= WALK_FRAME_TIME) {
            walkTimer -= WALK_FRAME_TIME;
            walkFrame = (walkFrame + 1) % WALK_FRAME_COUNT;
        }
    } else {
        walkTimer = 0;
        walkFrame = 0;
    }

    drawGame();
    requestAnimationFrame(gameLoop);
}

//start the game loop
requestAnimationFrame(gameLoop);
