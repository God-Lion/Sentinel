


# Provision L4 GPU VM, run setup, and start the UI tunnel
.\colab.ps1 up -Session agent-pipline -Gpu A100 -HighMem

.\colab.ps1 up -Session agent-pipline -Gpu L4

.\colab.ps1 start -Session agent-pipline
.\colab.ps1 ssh -Session agent-pipline

# Or pick A100 with high memory
.\colab.ps1 up -Session agent-pipline -Gpu A100 -HighMem

# Check CLI sessions, API health, logs, ollama, and GPU
.\colab.ps1 status -Session agent-pipline

# Open an interactive shell directly in /content/agent_pipline
.\colab.ps1 ssh -Session agent-pipline

# Stop the VM and release the GPU
.\colab.ps1 stop -Session agent-pipline












bash


chmod +x colab.sh

# Provision L4 GPU VM, run setup, and start UI tunnel
./colab.sh up --session agent-pipline --gpu L4

# Or pick A100 with high memory
./colab.sh up --session agent-pipline --gpu A100 --high-mem

# Inspect CLI session, health, logs, ollama, and GPU
./colab.sh status -s agent-pipline

# Open an interactive shell directly (no Pinggy needed)
./colab.sh ssh -s agent-pipline

# Tear down the VM and release the GPU when done
./colab.sh stop -s agent-pipline