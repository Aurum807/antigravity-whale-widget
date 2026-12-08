Set WshShell = CreateObject("WScript.Shell")
Set FSO = CreateObject("Scripting.FileSystemObject")
Dir = FSO.GetParentFolderName(WScript.ScriptFullName)
ElectronExe = Dir & "\node_modules\electron\dist\electron.exe"
WshShell.Run """" & ElectronExe & """ """ & Dir & """", 0, False
