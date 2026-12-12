# Windows PowerShell UI Automation against the running, unmodified portable app.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][int]$AppPid,
    [Parameter(Mandatory)][string]$Tools,
    [Parameter(Mandatory)][string]$Destination,
    [Parameter(Mandatory)][string]$Receipt,
    [string]$AssetSession,
    [switch]$SaveEditorCopy,
    [ValidateSet('Fixture','Captions','AutomaticCaptions','SponsorBlock','Extras','Profiles','EditSource','Playlist')][string]$Scenario='Fixture'
)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$window=[Windows.Automation.AutomationElement]::FromHandle((Get-Process -Id $AppPid).MainWindowHandle)
$scope=[Windows.Automation.TreeScope]::Descendants
$ae=[Windows.Automation.AutomationElement]
$ffmpeg=Join-Path $Tools 'ffmpeg.exe'
$ffprobe=Join-Path $Tools 'ffprobe.exe'
$fixtureScript=Join-Path $PSScriptRoot 'chapter-caption-fixture.cjs'
$evidence=[ordered]@{scenario=$Scenario; outputs=@()}
function Find-Control($Root,$Property,$Value) {
    $Root.FindFirst($scope,[Windows.Automation.PropertyCondition]::new($Property,$Value))
}
function Wait-Control($Property,$Value) {
    $end=[DateTime]::UtcNow.AddSeconds(100)
    do {
        $control=Find-Control $window $Property $Value
        if ($control -and $control.Current.IsEnabled) {return $control}
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $end)
    throw "Packaged window did not expose '$Value'."
}
function ById($Id) {Wait-Control $ae::AutomationIdProperty $Id}
function Invoke-Control($Control) {$Control.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()}
function Set-Text($Id,$Text) {(ById $Id).GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($Text)}
function Open-Panel($Name) {
    $control=Wait-Control $ae::NameProperty $Name
    $expand=$null
    if ($control.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$expand)) {
        if ($expand.Current.ExpandCollapseState -eq 'Collapsed') {$expand.Expand()}
    } else {Invoke-Control $control}
}
function Select-Choice($Id,$Name) {
    if ($Id -in 'dl-profile','dl-content') {
        $values=@{'Compatible MP4'='compatible';'Maximum Quality'='maximum';'Video + Audio'='av';'Video Only'='video';'Audio Only'='audio';'Extras Only'='extras'}
        $radio=ById "$Id-$($values[$Name])"
        $radio.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern).Select()
        return
    }
    $end=[DateTime]::UtcNow.AddSeconds(20)
    do {
        $select=ById $Id
        $select.SetFocus()
        $expand=$select.GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern)
        if ($expand.Current.ExpandCollapseState -ne 'Expanded') {$expand.Expand()}
        Start-Sleep -Milliseconds 250
        $choice=Find-Control $window $ae::NameProperty $Name
        if ($choice -and $choice.Current.IsEnabled) {
            $choice.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern).Select()
            return
        }
    } while ([DateTime]::UtcNow -lt $end)
    throw "The '$Id' menu did not offer '$Name'."
}
function Check-Choice($Property,$Value,$Checked=$true) {
    $control=Wait-Control $Property $Value
    $toggle=$control.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    if (($toggle.Current.ToggleState -eq 'On') -ne $Checked) {$toggle.Toggle()}
}
function Assert-ResolutionMenu($Best,[int[]]$Heights) {
    $expected=@($Best)+@($Heights | ForEach-Object {"Up to ${_}p"})
    $listItems=[Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty,[Windows.Automation.ControlType]::ListItem)
    $end=[DateTime]::UtcNow.AddSeconds(20)
    do {
        $select=ById 'dl-height'
        $select.SetFocus()
        $expand=$select.GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern)
        if ($expand.Current.ExpandCollapseState -ne 'Expanded') {$expand.Expand()}
        Start-Sleep -Milliseconds 250
        $items=$select.FindAll($scope,$listItems)
        $actual=@($items | ForEach-Object {$_.Current.Name})
        if (($actual -join '|') -ceq ($expected -join '|')) {break}
    } while ([DateTime]::UtcNow -lt $end)
    if (($actual -join '|') -cne ($expected -join '|')) {
        throw "Resolution menu offered [$($actual -join ', ')], expected [$($expected -join ', ')]."
    }
    # WebView2 exposes Collapse on the open HTML select but can reject it.
    # Choose the uncapped option through the same list the user sees.
    $items[0].GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern).Select()
}
function Preview($Url) {
    Set-Text 'download-url' $Url
    Invoke-Control (ById 'download-preview-button')
    [void](ById 'dl-content-extras')
}
function Count-Named($Name) {
    $window.FindAll($scope,[Windows.Automation.PropertyCondition]::new($ae::NameProperty,$Name)).Count
}
function Get-HistoryOutcomes {
    $list=Find-Control $window $ae::AutomationIdProperty 'desktop-history-list'
    if (!$list) {return}
    foreach ($control in $list.FindAll($scope,[Windows.Automation.Condition]::TrueCondition)) {
        $id=$control.Current.AutomationId
        if ($id -like 'history-outcome-*') {
            [pscustomobject]@{Id=$id; Summary=$control.Current.Name}
        }
    }
}
function Save-Selection([int]$Expected, [switch]$MissingExtras) {
    $before=@(Get-ChildItem -LiteralPath $Destination -File | ForEach-Object FullName)
    $previous=@(Get-HistoryOutcomes | ForEach-Object Id)
    $wanted=if (!$Expected) {'Failed'} elseif ($MissingExtras) {'Saved with missing extras'} else {'Saved'}
    if ($Scenario -eq 'Playlist') { $wanted="$Expected saved" }
    Invoke-Control (ById 'download-start')
    $end=[DateTime]::UtcNow.AddMinutes(5)
    do {
        # An Open File button can appear while later outputs are still saving.
        # A failed acquisition leaves the queue and is recorded only in History.
        $newOutcome=Get-HistoryOutcomes | Where-Object { $_.Id -notin $previous -and $_.Summary } | Select-Object -First 1
        if ($newOutcome) {
            $status=$newOutcome.Summary.Split([char]0xb7)[0].Trim()
            if ($Scenario -eq 'Playlist' -and $status -ne $wanted -and $newOutcome.Summary -notmatch 'failed|cancelled') {
                Start-Sleep -Milliseconds 250
                continue
            }
            if ($status -ne $wanted -or ($Scenario -eq 'Playlist' -and $newOutcome.Summary -match 'failed|cancelled')) {
                throw "Expected '$wanted' in Download History, got '$($newOutcome.Summary)'."
            }
            break
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $end)
    if ([DateTime]::UtcNow -ge $end) {throw 'Packaged download did not reach its terminal state.'}
    $new=@(Get-ChildItem -LiteralPath $Destination -File | Where-Object {$before -notcontains $_.FullName} | Sort-Object Name)
    if ($new.Count -ne $Expected) {throw "Expected $Expected new files, got $($new.Count)."}
    $new | ForEach-Object FullName
}
function Set-Captions($Mode,$Language) {
    Select-Choice 'dl-content' 'Extras Only'
    Check-Choice $ae::AutomationIdProperty 'dl-subs'
    Select-Choice 'dl-submode' $Mode
    Set-Text 'dl-langs' $Language
}
function Probe($File) {
    $json=& $ffprobe -v error -show_entries 'stream=codec_type,codec_name,height:format=duration:chapter=start_time,end_time:chapter_tags=title' -of json $File
    if ($LASTEXITCODE) {throw 'FFprobe could not read a saved output.'}
    $json | Out-String | ConvertFrom-Json
}
function Record-File($Mode,$File) {
    $evidence.outputs+=@{mode=$Mode;extension=[IO.Path]::GetExtension($File);bytes=(Get-Item -LiteralPath $File).Length}
}
function Get-MediaReads([uri]$Source) {
    $url = [uri]::new($Source,'/fixture-media-reads.json')
    if ($url.Host -ne '127.0.0.1' -or $url.Scheme -ne 'http') {throw 'Expected the local generated fixture.'}
    Invoke-RestMethod -Uri $url -TimeoutSec 10 -MaximumRedirection 0
}
function Save-EditorResult($Directory) {
    $save = ById 'conversion-download'
    if ($save.Current.Name -notlike 'Save MKV*') {throw 'The editor did not offer the merged MKV original.'}
    $before = @(Get-ChildItem -LiteralPath $Directory -File | ForEach-Object FullName)
    Invoke-Control $save
    $end = [DateTime]::UtcNow.AddSeconds(30)
    do {
        $files = @(Get-ChildItem -LiteralPath $Directory -File -Filter '*.mkv' | Where-Object FullName -notin $before)
        if ($files.Count -eq 1) {return $files[0].FullName}
        if ($files.Count -gt 1) {throw 'Local Media published more than one editor result.'}
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $end)
    throw 'Local Media did not save the result to the configured output folder.'
}
function Read-Caption($File) {
    if ($File -notmatch '\.srt$') {throw 'Expected an SRT companion.'}
    $facts=Probe $File
    if ($facts.streams.Count -ne 1 -or $facts.streams[0].codec_name -ne 'subrip') {throw 'FFprobe could not identify a single SRT stream.'}
    $text=[IO.File]::ReadAllText($File).Trim().Replace("`r","")
    if ($text -notmatch '(?m)^\d\d:\d\d:\d\d,\d{3} --> \d\d:\d\d:\d\d,\d{3}\n\S') {throw 'Missing timed SRT text.'}
    return $text
}
if (!(Test-Path -LiteralPath $Destination -PathType Container)) {throw 'A known existing output folder is required.'}
$server=$null
try {
    if ($Scenario -in 'Profiles','Fixture','EditSource') {
        if ($Scenario -in 'Profiles','EditSource') {$fixtureScript=Join-Path $PSScriptRoot 'profile-fixture.cjs'}
        $start=New-Object Diagnostics.ProcessStartInfo
        $start.FileName=(Get-Command node.exe).Source
        $start.Arguments='"{0}" serve "{1}"' -f $fixtureScript,$ffmpeg
        $start.UseShellExecute=$false
        $start.CreateNoWindow=$true
        $start.RedirectStandardInput=$true
        $start.RedirectStandardOutput=$true
        $server=[Diagnostics.Process]::Start($start)
        $ready=$server.StandardOutput.ReadLineAsync()
        if (!$ready.Wait(30000) -or !$ready.Result) {throw 'Download fixture did not start.'}
        $urls=$ready.Result | ConvertFrom-Json
    }
    if ($Scenario -eq 'Playlist') {
        # Opt-in only. Keep source URLs, titles and output paths out of the receipt.
        if (!$env:LVOVD_QA_PLAYLIST_URL) {throw 'Provide a maintainer-owned playlist URL.'}
        Preview $env:LVOVD_QA_PLAYLIST_URL
        Invoke-Control (ById 'playlist-none')
        $group=ById 'download-playlist'
        $checkboxes=[Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty,[Windows.Automation.ControlType]::CheckBox)
        $choices=@(foreach ($box in $group.FindAll($scope,$checkboxes)) {
            if ($box.Current.IsEnabled -and $box.Current.Name -match '\s(\d+):(\d\d)$') {
                [pscustomobject]@{Box=$box; Seconds=[int]$Matches[1]*60+[int]$Matches[2]}
            }
        })
        $pair=@($choices | Where-Object { $_.Seconds -gt 0 -and $_.Seconds -le 600 } | Sort-Object Seconds | Select-Object -First 2)
        if ($pair.Count -ne 2) {throw 'Need two selectable videos under ten minutes for this live check.'}
        foreach ($item in $pair) { $item.Box.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Toggle() }
        Select-Choice 'dl-height' 'Up to 360p'
        if ((ById 'download-start').Current.Name -ne 'Download Selected (2)') {throw 'Unexpected playlist selection.'}
        $files=@(Save-Selection 2)
        foreach ($file in $files) {
            $facts=Probe $file
            if ((($facts.streams.codec_type | Sort-Object) -join ',') -ne 'audio,video') {throw 'Expected playable audio and video.'}
            $height=($facts.streams | Where-Object codec_type -eq 'video').height
            if ([int]$height -le 0 -or [int]$height -gt 360) {throw 'Playlist resolution exceeded the selected cap.'}
            Record-File 'playlist' $file
        }
    } elseif ($Scenario -eq 'Profiles') {
        for ($i=0;$i -lt $urls.cases.Count;$i++) {
            $case=$urls.cases[$i]
            Preview $case.url
            $profile=if ($case.profile -eq 'compatible') {'Compatible MP4'} else {'Maximum Quality'}
            Select-Choice 'dl-profile' $profile
            if ($case.cap) { Select-Choice 'dl-height' "Up to $($case.cap)p" }
            $file=Save-Selection 1
            & node.exe $fixtureScript verify $ffprobe $i $file
            if ($LASTEXITCODE) {throw 'Saved streams differed from the expected profile selection.'}
            Record-File "$($case.source) $profile $($case.cap) $($case.video) $($case.audio)" $file
        }
        $compatible=@(8640,4320,2160,1440,540,480,360,240,144)
        $maximum=@(8640,4320,2160,1440,1080,720,540,480,360,240,144)
        Preview $urls.unknownResolution
        $height=Find-Control $window $ae::AutomationIdProperty 'dl-height'
        if (!$height -or $height.Current.IsEnabled) {throw 'Unknown source dimensions must disable the resolution menu.'}
        Preview $urls.resolutions
        Assert-ResolutionMenu 'Best compatible resolution' $compatible
        Select-Choice 'dl-profile' 'Maximum Quality'
        Assert-ResolutionMenu 'Best available resolution' $maximum
        Select-Choice 'dl-content' 'Video Only'
        Assert-ResolutionMenu 'Best available resolution' ($maximum -ne 1080)
        Select-Choice 'dl-profile' 'Compatible MP4'
        Assert-ResolutionMenu 'Best compatible resolution' $compatible
        $evidence.resolutionMenus=@{compatible=$compatible;maximum=$maximum;videoOnlyMaximum=($maximum -ne 1080);videoOnlyCompatible=$compatible}
        foreach ($content in 'Audio Only','Extras Only') {
            Select-Choice 'dl-height' 'Up to 144p'
            Select-Choice 'dl-content' $content
            $action=if ($content -eq 'Audio Only') {'Download Audio'} else {'Download Extras'}
            $end=[DateTime]::UtcNow.AddSeconds(10)
            do {
                $startButton=Find-Control $window $ae::AutomationIdProperty 'download-start'
                $height=Find-Control $window $ae::AutomationIdProperty 'dl-height'
                $inactive=$startButton -and $startButton.Current.Name -eq $action -and (!$height -or !$height.Current.IsEnabled)
                if (!$inactive) {Start-Sleep -Milliseconds 150}
            } while (!$inactive -and [DateTime]::UtcNow -lt $end)
            if (!$inactive) {throw "$content did not expose its download action and deactivate the resolution control."}
            if ($content -eq 'Audio Only') {Select-Choice 'dl-audio' 'Source Audio'}
            else {Check-Choice $ae::AutomationIdProperty 'dl-metadata'}
            $file=Save-Selection 1
            if ($content -eq 'Audio Only') {
                & node.exe $fixtureScript verify-audio $ffprobe $file
                if ($LASTEXITCODE) {throw 'Source Audio did not preserve the expected Opus packets.'}
                Preview $urls.resolutions
            } elseif ($file -notlike '*.info.json' -or !(Get-Content -Raw -LiteralPath $file | ConvertFrom-Json).id) {
                throw 'Extras Only did not publish the expected provider metadata.'
            }
            Record-File "144p to $content" $file
        }
    } elseif ($Scenario -eq 'EditSource') {
        $session = Get-Item -LiteralPath $AssetSession
        $sessionsRoot = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'com.landonrivers.lvovd.preview\sessions'
        if ($session.Parent.FullName -ne $sessionsRoot -or $session.Name -notlike 'lvovd-desktop-*' -or
            ($session.Attributes -band [IO.FileAttributes]::ReparsePoint)) {throw 'Expected the asset session from this launch.'}
        $beforeAssets = @(Get-ChildItem -LiteralPath $session.FullName -Directory | ForEach-Object Name)
        $case = @($urls.cases | Where-Object { $_.source -eq 'separate' -and $_.cap -eq 720 })
        if ($case.Count -ne 1) {throw 'Missing competing 720p edit-source fixture.'}
        $beforeExports = @(Get-ChildItem -LiteralPath $Destination -File | ForEach-Object FullName)
        $beforeJobs = Count-Named 'Open File'
        Preview $case[0].url
        Select-Choice 'dl-profile' 'Maximum Quality'
        Select-Choice 'dl-height' 'Up to 720p'
        Open-Panel 'Time range and chapters'
        Select-Choice 'dl-range' 'Custom range'
        Set-Text 'dl-start' '0.25'
        Set-Text 'dl-end' '0.50'
        Open-Panel 'Extras'
        Check-Choice $ae::AutomationIdProperty 'dl-metadata'
        if (@((Get-MediaReads $case[0].url).PSObject.Properties).Count) {throw 'Preview unexpectedly transferred fixture tracks.'}
        Invoke-Control (ById 'download-edit-source')
        [void](ById 'conversion-start')
        $endTime = (ById 'editor-end-time').GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
        if ($endTime -notmatch '^00:00:01\.\d{3}$') {throw "Editor did not receive the full source duration: $endTime"}
        Open-Panel 'Media Details'
        $dimensions = '1280 ' + [char]0x00d7 + ' 720'
        foreach ($fact in 'VP9','Opus',$dimensions) {[void](Wait-Control $ae::NameProperty $fact)}
        $newAssets = @(Get-ChildItem -LiteralPath $session.FullName -Directory | Where-Object {
            $_.Name -notin $beforeAssets -and $_.Name -match '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
        })
        if ($newAssets.Count -ne 1 -or ($newAssets[0].Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Expected one new owned source in this workbench.'
        }
        $original = Get-Item -LiteralPath (Join-Path $newAssets[0].FullName 'media.mkv')
        if ($original.Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'Unexpected link in the fixture source.'}
        $chosen = [array]::IndexOf($urls.cases,$case[0])
        & node.exe $fixtureScript verify-editor $ffprobe $chosen $original.FullName
        if ($LASTEXITCODE) {throw 'The owned editor source did not preserve the selected full-length video and audio packets.'}
        Record-File 'Owned editor original, Maximum Quality, 720p' $original.FullName
        Invoke-Control (ById 'conversion-start')
        if ((ById 'conversion-download').Current.Name -notlike 'Save MKV*') {throw 'No-op processing did not prepare the MKV result.'}
        $evidence.preparedResult = 'MKV'
        $result = $null
        if ($SaveEditorCopy) {
            $result = Save-EditorResult $Destination
            & node.exe $fixtureScript verify-editor $ffprobe $chosen $result
            if ($LASTEXITCODE) {throw 'The saved result did not preserve the selected full-length video and audio packets.'}
            Record-File 'Saved editor original' $result
        }
        $reads = Get-MediaReads $case[0].url
        if ($reads.'/vp9.mp4' -ne 1 -or $reads.'/opus.mp4' -ne 1 -or @($reads.PSObject.Properties).Count -ne 2) {
            throw "Expected exactly one GET for each selected track, observed $($reads | ConvertTo-Json -Compress)."
        }
        $afterExports = @(Get-ChildItem -LiteralPath $Destination -File | ForEach-Object FullName | Where-Object { $_ -ne $result })
        if (($beforeExports -join '|') -cne ($afterExports -join '|') -or (Count-Named 'Open File') -ne $beforeJobs) {
            throw 'Edit Source Video published a Download output or created a saved Download job.'
        }
        $evidence.mediaReads = $reads
        $evidence.editorEnd = $endTime
        $evidence.dimensions = $dimensions
    } elseif ($Scenario -eq 'Fixture') {
        Preview $urls.chapters
        Open-Panel 'Time range and chapters'
        Select-Choice 'dl-range' 'Selected chapters'
        Check-Choice $ae::NameProperty '1. Opening'
        Check-Choice $ae::NameProperty '3. Ending'
        $files=@(Save-Selection 2)
        & node.exe $fixtureScript chapters $ffmpeg $ffprobe @files
        if ($LASTEXITCODE) {throw 'Saved chapter verification failed.'}
        foreach ($file in $files) {Record-File 'chapter' $file}
        Preview $urls.captions
        Set-Captions 'Creator subtitles' 'en,fr'
        $files=@(Save-Selection 2)
        & node.exe $fixtureScript captions @files
        if ($LASTEXITCODE) {throw 'Saved caption verification failed.'}
        foreach ($file in $files) {Record-File 'creator' $file}
        Preview $urls.captions
        Set-Captions 'Creator and automatic' 'zz'
        [void](Save-Selection 0)
        $evidence.unavailableLanguage='Failed without publication'
        Preview $urls.captions
        Set-Captions 'Creator and automatic' 'zz'
        Check-Choice $ae::AutomationIdProperty 'dl-metadata'
        $file=Save-Selection 1 -MissingExtras
        if (!$file.EndsWith('.info.json') -or !(Get-Content -Raw -LiteralPath $file | ConvertFrom-Json).id) {
            throw 'The available metadata did not survive a missing caption.'
        }
        Record-File 'partial-extras' $file
    } elseif ($Scenario -eq 'Extras') {
        $url=$env:LVOVD_QA_EXTRAS_URL
        $sourceId=$env:LVOVD_QA_EXTRAS_ID
        if (!$url -or !$sourceId) {throw 'Provide a maintainer-owned URL and its expected video ID.'}
        foreach ($choice in 'thumbnail','metadata','both') {
            Preview $url
            $title=(ById 'download-title').Current.Name
            if (!$title) {throw 'Preview did not identify the source.'}
            Select-Choice 'dl-content' 'Extras Only'
            $wantImage=$choice -ne 'metadata'
            $wantJson=$choice -ne 'thumbnail'
            Check-Choice $ae::AutomationIdProperty 'dl-thumbnail' $wantImage
            Check-Choice $ae::AutomationIdProperty 'dl-metadata' $wantJson
            $files=@(Save-Selection ([int]$wantImage + [int]$wantJson))
            $images=@($files | Where-Object { $_.EndsWith('.jpg') })
            $jsonFiles=@($files | Where-Object { $_.EndsWith('.info.json') })
            if ($images.Count -ne [int]$wantImage -or $jsonFiles.Count -ne [int]$wantJson) {throw 'Unexpected set of published companion files.'}
            foreach ($file in $images) {
                $facts=Probe $file
                if ($facts.streams.Count -ne 1 -or $facts.streams[0].codec_name -ne 'mjpeg') {throw 'Expected one JPEG image.'}
                & $ffmpeg -nostdin -v error -xerror -i $file -frames:v 1 -f null -
                if ($LASTEXITCODE) {throw 'Saved thumbnail did not decode.'}
            }
            foreach ($file in $jsonFiles) {
                $info=Get-Content -Raw -Encoding utf8 -LiteralPath $file | ConvertFrom-Json
                if ($info.id -cne $sourceId -or $info.title -cne $title) {throw 'Saved metadata differed from the reviewed source.'}
            }
            foreach ($file in $files) {Record-File $choice $file}
        }
    } elseif ($Scenario -in 'Captions','AutomaticCaptions') {
        $url=$env:LVOVD_QA_CAPTION_URL
        if (!$url) {throw 'Set LVOVD_QA_CAPTION_URL to a maintainer-owned source with the required caption tracks.'}
        if ($Scenario -eq 'Captions') {
            foreach ($mode in 'Creator subtitles','Automatic captions','Creator and automatic') {
                Preview $url
                Set-Captions $mode 'en'
                $file=Save-Selection 1
                $cues=Read-Caption $file
                if ($mode -eq 'Creator subtitles') {$creator=$cues}
                if ($mode -eq 'Automatic captions' -and $cues -ceq $creator) {throw 'Fixture did not distinguish the two caption sources.'}
                if ($mode -eq 'Creator and automatic' -and $cues -cne $creator) {throw 'Both mode did not prefer the creator track.'}
                Record-File $mode $file
            }
        }
        $language=$env:LVOVD_QA_AUTO_LANGUAGE
        if (!$language) {throw 'Set LVOVD_QA_AUTO_LANGUAGE to a reviewed language offered only as automatic captions.'}
        foreach ($mode in 'Automatic captions','Creator and automatic') {
            Preview $url
            Set-Captions $mode $language
            $file=Save-Selection 1
            $cues=Read-Caption $file
            if ($mode -eq 'Automatic captions') {$automatic=$cues}
            elseif ($cues -cne $automatic) {throw 'Both mode did not fall back to the automatic track.'}
            Record-File "$mode (automatic-only language)" $file
        }
    } else {
        $url=$env:LVOVD_QA_SPONSOR_URL
        if (!$url) {throw 'Set LVOVD_QA_SPONSOR_URL to a maintainer-owned source with a known outro.'}
        $segmentStart=[double]::Parse($env:LVOVD_QA_SEGMENT_START,[cultureinfo]::InvariantCulture)
        $segmentEnd=[double]::Parse($env:LVOVD_QA_SEGMENT_END,[cultureinfo]::InvariantCulture)
        if ($segmentEnd -le $segmentStart) {throw 'Expected independently confirmed segment bounds.'}
        foreach ($mode in 'Off','Mark','Remove') {
            Preview $url
            Select-Choice 'dl-height' 'Up to 144p'
            if ($mode -ne 'Off') {
                Open-Panel 'SponsorBlock'
                Select-Choice 'dl-sponsor' $mode
                Check-Choice $ae::NameProperty 'Sponsor' $false
                Check-Choice $ae::NameProperty 'Outro'
            }
            $file=Save-Selection 1
            $facts=Probe $file
            # MP4 may carry a chapter data track alongside the audio and video.
            if (@($facts.streams | Where-Object codec_type -eq 'audio').Count -ne 1 -or
                @($facts.streams | Where-Object codec_type -eq 'video').Count -ne 1) {throw 'Missing saved audio or video stream.'}
            $duration=[double]::Parse($facts.format.duration,[cultureinfo]::InvariantCulture)
            $marked=@($facts.chapters | Where-Object {$_.tags.title -match 'SponsorBlock|Endcards|Outro'})
            if ($mode -eq 'Off') {
                $original=$duration
                if ($marked.Count) {throw 'Off unexpectedly annotated this source.'}
            } elseif ($mode -eq 'Mark') {
                if ([Math]::Abs($duration-$original) -gt 1 -or $marked.Count -ne 1 -or
                    [Math]::Abs([double]$marked[0].start_time-$segmentStart) -gt 1 -or
                    [Math]::Abs([double]$marked[0].end_time-$segmentEnd) -gt 1) {throw 'Marked output differed from the independently reviewed outro.'}
            } elseif ([Math]::Abs($duration-($original-($segmentEnd-$segmentStart))) -gt 1 -or $marked.Count) {throw 'Removed output duration or chapters are incorrect.'}
            & $ffmpeg -nostdin -v error -xerror -i $file -map 0:v:0 -map 0:a:0 -f null -
            if ($LASTEXITCODE) {throw 'Saved tracks did not fully decode.'}
            Record-File $mode $file
        }
    }
    $evidence | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 -LiteralPath $Receipt
    Write-Output "PASS packaged $Scenario ($($evidence.outputs.Count) validated files)"
} finally {
    if ($server) {
        $server.StandardInput.Close()
        if (!$server.WaitForExit(5000)) {$server.Kill();$server.WaitForExit()}
        $server.Dispose()
    }
}
