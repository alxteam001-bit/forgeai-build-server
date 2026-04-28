const express = require('express');
const cors = require('cors');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json({ limit: '20mb' }));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// ── HEALTH CHECK ──────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ForgeAI Build Server Running ✅' });
});

// ── MAIN BUILD ENDPOINT ───────────────────
app.post('/build', async (req, res) => {
  const { projectId, files, framework, appName } = req.body;

  if (!projectId || !files || !appName) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Immediately respond — build happens in background
  res.json({ 
    success: true, 
    message: 'Build started! Check status via Supabase.' 
  });

  // Background build
  buildInBackground(projectId, files, framework, appName);
});

// ── BACKGROUND BUILD FUNCTION ─────────────
async function buildInBackground(projectId, files, framework, appName) {
  const workDir = `/tmp/build_${projectId}_${Date.now()}`;

  try {
    // Update status: building
    await updateStatus(projectId, 'building', 'Setting up project files...');

    // Write all files to disk
    await writeFiles(workDir, files);
    await updateStatus(projectId, 'building', 'Installing dependencies...');

    let exePath;

    if (framework === 'python' || framework === 'python-tkinter' || framework === 'python-customtkinter') {
      exePath = await buildPython(workDir, appName, projectId);
    } else {
      // Default: electron
      exePath = await buildElectron(workDir, appName, projectId);
    }

    await updateStatus(projectId, 'uploading', 'Uploading your .exe file...');

    // Upload to Supabase Storage
    const downloadUrl = await uploadExe(exePath, projectId, appName);

    // Final update
    await supabase
      .from('projects')
      .update({
        status: 'ready',
        exe_url: downloadUrl,
        build_completed_at: new Date().toISOString()
      })
      .eq('id', projectId);

    await logStep(projectId, '✅ Build complete! Your .exe is ready.', 'done');

  } catch (error) {
    console.error('Build failed:', error.message);
    await supabase
      .from('projects')
      .update({
        status: 'failed',
        error_message: error.message
      })
      .eq('id', projectId);

    await logStep(projectId, `❌ Build failed: ${error.message}`, 'error');
  } finally {
    // Cleanup temp files
    exec(`rm -rf ${workDir}`, () => {});
  }
}

// ── WRITE FILES ───────────────────────────
async function writeFiles(workDir, files) {
  fs.mkdirSync(workDir, { recursive: true });
  for (const file of files) {
    const filePath = path.join(workDir, file.path);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, file.content, 'utf8');
  }
}

// ── PYTHON BUILD ──────────────────────────
function buildPython(workDir, appName, projectId) {
  return new Promise(async (resolve, reject) => {
    await logStep(projectId, '🐍 Installing Python packages...', 'running');
    
    const installCmd = `cd "${workDir}" && pip3 install -r requirements.txt 2>&1`;
    exec(installCmd, { timeout: 180000 }, async (err, stdout) => {
      if (err) return reject(new Error('pip install failed: ' + stdout));

      await logStep(projectId, '⚙️ Building .exe with PyInstaller...', 'running');
      
      const buildCmd = `cd "${workDir}" && pyinstaller --onefile --windowed --name="${appName}" main.py 2>&1`;
      exec(buildCmd, { timeout: 300000 }, (err2, stdout2) => {
        if (err2) return reject(new Error('PyInstaller failed: ' + stdout2));
        
        const exePath = path.join(workDir, 'dist', `${appName}`);
        if (!fs.existsSync(exePath) && !fs.existsSync(exePath + '.exe')) {
          return reject(new Error('EXE file not found after build'));
        }
        resolve(fs.existsSync(exePath + '.exe') ? exePath + '.exe' : exePath);
      });
    });
  });
}

// ── ELECTRON BUILD ────────────────────────
function buildElectron(workDir, appName, projectId) {
  return new Promise(async (resolve, reject) => {
    await logStep(projectId, '📦 Installing npm packages...', 'running');
    
    const installCmd = `cd "${workDir}" && npm install 2>&1`;
    exec(installCmd, { timeout: 180000 }, async (err, stdout) => {
      if (err) return reject(new Error('npm install failed: ' + stdout));

      await logStep(projectId, '⚙️ Building .exe with Electron Builder...', 'running');
      
      const buildCmd = `cd "${workDir}" && npx electron-builder --linux --x64 2>&1`;
      exec(buildCmd, { timeout: 300000 }, (err2, stdout2) => {
        if (err2) return reject(new Error('electron-builder failed: ' + stdout2));
        
        const distDir = path.join(workDir, 'dist');
        const files = fs.readdirSync(distDir);
        const appFile = files.find(f => f.endsWith('.AppImage') || f.endsWith('.exe'));
        
        if (!appFile) return reject(new Error('Built file not found'));
        resolve(path.join(distDir, appFile));
      });
    });
  });
}

// ── UPLOAD TO SUPABASE ────────────────────
async function uploadExe(exePath, projectId, appName) {
  const fileBuffer = fs.readFileSync(exePath);
  const ext = path.extname(exePath) || '.bin';
  const fileName = `${projectId}/${appName}${ext}`;

  const { error } = await supabase.storage
    .from('exe-files')
    .upload(fileName, fileBuffer, {
      contentType: 'application/octet-stream',
      upsert: true
    });

  if (error) throw new Error('Upload failed: ' + error.message);

  const { data } = supabase.storage
    .from('exe-files')
    .getPublicUrl(fileName);

  return data.publicUrl;
}

// ── HELPERS ───────────────────────────────
async function updateStatus(projectId, status, message) {
  await supabase
    .from('projects')
    .update({ status, current_step: message })
    .eq('id', projectId);
  
  await logStep(projectId, message, 'running');
}

async function logStep(projectId, message, status) {
  await supabase
    .from('build_logs')
    .insert({ project_id: projectId, message, status });
}

app.listen(3001, '0.0.0.0', () => {
  console.log('🔨 ForgeAI Build Server running on port 3001');
});
