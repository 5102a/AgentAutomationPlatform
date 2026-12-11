using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;

static class StagehandNativeLauncher {
    static string Quote(string value) { return "\"" + value + "\""; }

    static async Task Forward(Stream input, Stream output) {
        byte[] buffer = new byte[32768];
        int length;
        while ((length = await input.ReadAsync(buffer, 0, buffer.Length)) != 0) {
            await output.WriteAsync(buffer, 0, length);
            await output.FlushAsync();
        }
    }

    static int Main() {
        try {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            string[] command = File.ReadAllLines(Path.Combine(root, "launcher.txt"));
            if (command.Length != 4) return 2;
            var options = new ProcessStartInfo(command[0], Quote(command[1]) + " " + Quote(command[2]) + " " + Quote(command[3])) {
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            using (Process child = Process.Start(options)) {
                child.ErrorDataReceived += (sender, line) => {
                    if (line.Data != null) Console.Error.WriteLine(line.Data);
                };
                child.BeginErrorReadLine();
                Task input = Forward(Console.OpenStandardInput(), child.StandardInput.BaseStream);
                Task output = Forward(child.StandardOutput.BaseStream, Console.OpenStandardOutput());
                if (Task.WaitAny(input, output) == 0) child.StandardInput.Close();
                if (!output.Wait(3000) && !child.HasExited) child.Kill();
                if (!child.WaitForExit(1000)) child.Kill();
                return child.HasExited ? child.ExitCode : 1;
            }
        } catch (Exception error) {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
