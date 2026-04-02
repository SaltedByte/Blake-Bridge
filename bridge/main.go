package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/rand"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bwmarrin/discordgo"
	"github.com/gorilla/websocket"
	"github.com/pion/rtp"
	"github.com/zaf/g711"
	"gopkg.in/hraban/opus.v2"
)

const (
	discordSampleRate = 48000
	discordChannels   = 2
	discordFrameSize  = 960
	phoneSampleRate   = 8000
	rtpPayloadTypePCMU = 0
)

type config struct {
	discordBotToken     string
	discordGuildID      string
	discordVoiceID      string
	discordTextID       string
	ariBaseURL          string
	ariUsername         string
	ariPassword         string
	ariApp              string
	mediaBindAddr       string
	mediaAdvertiseHost  string
}

type app struct {
	cfg        config
	httpClient *http.Client
	discord    *discordgo.Session
	mediaConn  *net.UDPConn

	mu      sync.Mutex
	session *callSession
}

type callSession struct {
	callChannelID     string
	externalChannelID string
	bridgeID          string
	discordVoice      *discordgo.VoiceConnection
	asteriskRTPAddr   *net.UDPAddr
	opusEncoder       *opus.Encoder
	opusDecoder       *opus.Decoder
	rtpSequence       uint16
	rtpTimestamp      uint32
	rtpSSRC           uint32
	done              chan struct{}
}

type ariEvent struct {
	Type        string      `json:"type"`
	Application string      `json:"application"`
	Channel     *ariChannel `json:"channel"`
}

type ariChannel struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type ariVarResponse struct {
	Value string `json:"value"`
}

func main() {
	cfg := loadConfig()

	mediaAddr, err := net.ResolveUDPAddr("udp", cfg.mediaBindAddr)
	if err != nil {
		log.Fatalf("resolve media bind addr: %v", err)
	}

	mediaConn, err := net.ListenUDP("udp", mediaAddr)
	if err != nil {
		log.Fatalf("listen udp: %v", err)
	}

	dg, err := discordgo.New("Bot " + cfg.discordBotToken)
	if err != nil {
		log.Fatalf("discord init: %v", err)
	}
	dg.Identify.Intents = discordgo.IntentsGuilds | discordgo.IntentsGuildVoiceStates
	if err := dg.Open(); err != nil {
		log.Fatalf("discord open: %v", err)
	}
	defer dg.Close()

	a := &app{
		cfg: cfg,
		httpClient: &http.Client{Timeout: 10 * time.Second},
		discord: dg,
		mediaConn: mediaConn,
	}

	log.Printf("bridge starting, media bind %s advertise %s", cfg.mediaBindAddr, cfg.mediaAdvertiseHost)

	go a.readMediaLoop()

	for {
		if err := a.runARIEventLoop(context.Background()); err != nil {
			log.Printf("ari event loop ended: %v", err)
		}
		time.Sleep(2 * time.Second)
	}
}

func loadConfig() config {
	required := func(key string) string {
		value := strings.TrimSpace(os.Getenv(key))
		if value == "" {
			log.Fatalf("missing required environment variable %s", key)
		}
		return value
	}

	return config{
		discordBotToken:    required("DISCORD_BOT_TOKEN"),
		discordGuildID:     required("DISCORD_GUILD_ID"),
		discordVoiceID:     required("DISCORD_VOICE_CHANNEL_ID"),
		discordTextID:      required("DISCORD_TEXT_CHANNEL_ID"),
		ariBaseURL:         strings.TrimRight(required("ARI_BASE_URL"), "/"),
		ariUsername:        required("ARI_USERNAME"),
		ariPassword:        required("ARI_PASSWORD"),
		ariApp:             envOrDefault("ARI_APP", "blake-bridge"),
		mediaBindAddr:      envOrDefault("MEDIA_BIND_ADDR", "0.0.0.0:40000"),
		mediaAdvertiseHost: envOrDefault("MEDIA_ADVERTISE_HOST", "bridge:40000"),
	}
}

func envOrDefault(key, fallback string) string {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	return value
}

func (a *app) runARIEventLoop(ctx context.Context) error {
	wsURL, err := a.buildARIWebsocketURL()
	if err != nil {
		return err
	}

	conn, _, err := websocket.DefaultDialer.DialContext(ctx, wsURL, nil)
	if err != nil {
		return fmt.Errorf("dial ari websocket: %w", err)
	}
	defer conn.Close()

	log.Printf("connected to ari websocket")

	for {
		_, message, err := conn.ReadMessage()
		if err != nil {
			return fmt.Errorf("read ari websocket: %w", err)
		}

		var event ariEvent
		if err := json.Unmarshal(message, &event); err != nil {
			log.Printf("ignore invalid ari event: %v", err)
			continue
		}

		a.handleARIEvent(event)
	}
}

func (a *app) buildARIWebsocketURL() (string, error) {
	base, err := url.Parse(a.cfg.ariBaseURL)
	if err != nil {
		return "", fmt.Errorf("parse ari base url: %w", err)
	}

	switch base.Scheme {
	case "http":
		base.Scheme = "ws"
	case "https":
		base.Scheme = "wss"
	default:
		return "", fmt.Errorf("unsupported ari scheme %q", base.Scheme)
	}

	base.Path = strings.TrimRight(base.Path, "/") + "/events"
	query := base.Query()
	query.Set("app", a.cfg.ariApp)
	query.Set("api_key", a.cfg.ariUsername+":"+a.cfg.ariPassword)
	query.Set("subscribeAll", "true")
	base.RawQuery = query.Encode()

	return base.String(), nil
}

func (a *app) handleARIEvent(event ariEvent) {
	if event.Channel == nil || event.Application != a.cfg.ariApp {
		return
	}

	switch event.Type {
	case "StasisStart":
		if strings.HasPrefix(event.Channel.Name, "UnicastRTP/") {
			return
		}
		if err := a.startCall(event.Channel.ID); err != nil {
			log.Printf("start call failed: %v", err)
			_ = a.hangupChannel(event.Channel.ID)
		}
	case "StasisEnd":
		a.mu.Lock()
		active := a.session
		a.mu.Unlock()

		if active == nil {
			return
		}

		if event.Channel.ID == active.callChannelID || event.Channel.ID == active.externalChannelID {
			log.Printf("stasis end for active channel %s", event.Channel.ID)
			a.stopCall("stasis end")
		}
	}
}

func (a *app) startCall(channelID string) error {
	a.mu.Lock()
	if a.session != nil {
		a.mu.Unlock()
		return fmt.Errorf("call already active")
	}
	a.mu.Unlock()

	bridgeID := fmt.Sprintf("bridge-%d", time.Now().UnixNano())
	if err := a.createBridge(bridgeID); err != nil {
		return err
	}
	if err := a.addChannelToBridge(bridgeID, channelID); err != nil {
		_ = a.deleteBridge(bridgeID)
		return err
	}

	externalChannelID, err := a.createExternalMedia()
	if err != nil {
		_ = a.deleteBridge(bridgeID)
		return err
	}

	if err := a.addChannelToBridge(bridgeID, externalChannelID); err != nil {
		_ = a.hangupChannel(externalChannelID)
		_ = a.deleteBridge(bridgeID)
		return err
	}

	rtpAddr, err := a.lookupExternalMediaAddr(externalChannelID)
	if err != nil {
		_ = a.hangupChannel(externalChannelID)
		_ = a.deleteBridge(bridgeID)
		return err
	}

	voiceConn, err := a.discord.ChannelVoiceJoin(a.cfg.discordGuildID, a.cfg.discordVoiceID, false, false)
	if err != nil {
		_ = a.hangupChannel(externalChannelID)
		_ = a.deleteBridge(bridgeID)
		return fmt.Errorf("discord voice join: %w", err)
	}

	for i := 0; i < 50 && !voiceConn.Ready; i++ {
		time.Sleep(100 * time.Millisecond)
	}
	if voiceConn.OpusRecv == nil {
		voiceConn.OpusRecv = make(chan *discordgo.Packet, 256)
	}
	if err := voiceConn.Speaking(true); err != nil {
		log.Printf("discord speaking enable failed: %v", err)
	}

	encoder, err := opus.NewEncoder(discordSampleRate, discordChannels, opus.AppVoIP)
	if err != nil {
		voiceConn.Disconnect()
		_ = a.hangupChannel(externalChannelID)
		_ = a.deleteBridge(bridgeID)
		return fmt.Errorf("opus encoder: %w", err)
	}
	_ = encoder.SetBitrate(64000)

	decoder, err := opus.NewDecoder(discordSampleRate, discordChannels)
	if err != nil {
		voiceConn.Disconnect()
		_ = a.hangupChannel(externalChannelID)
		_ = a.deleteBridge(bridgeID)
		return fmt.Errorf("opus decoder: %w", err)
	}

	session := &callSession{
		callChannelID:     channelID,
		externalChannelID: externalChannelID,
		bridgeID:          bridgeID,
		discordVoice:      voiceConn,
		asteriskRTPAddr:   rtpAddr,
		opusEncoder:       encoder,
		opusDecoder:       decoder,
		rtpSequence:       uint16(rand.Uint32()),
		rtpTimestamp:      rand.Uint32(),
		rtpSSRC:           rand.Uint32(),
		done:              make(chan struct{}),
	}

	a.mu.Lock()
	a.session = session
	a.mu.Unlock()

	go a.forwardDiscordToPhone(session)
	a.sendNotification(":telephone_receiver: Phone connected - caller joined the voice bridge.")

	log.Printf("call active caller=%s external=%s bridge=%s rtp=%s", channelID, externalChannelID, bridgeID, rtpAddr.String())
	return nil
}

func (a *app) stopCall(reason string) {
	a.mu.Lock()
	session := a.session
	if session == nil {
		a.mu.Unlock()
		return
	}
	a.session = nil
	a.mu.Unlock()

	close(session.done)

	if session.discordVoice != nil {
		_ = session.discordVoice.Speaking(false)
		session.discordVoice.Disconnect()
	}
	if session.externalChannelID != "" {
		_ = a.hangupChannel(session.externalChannelID)
	}
	if session.bridgeID != "" {
		_ = a.deleteBridge(session.bridgeID)
	}

	a.sendNotification(":telephone: Phone disconnected - caller left the voice bridge.")
	log.Printf("call stopped: %s", reason)
}

func (a *app) readMediaLoop() {
	buffer := make([]byte, 2048)

	for {
		n, _, err := a.mediaConn.ReadFromUDP(buffer)
		if err != nil {
			log.Printf("media read error: %v", err)
			time.Sleep(500 * time.Millisecond)
			continue
		}

		a.mu.Lock()
		session := a.session
		a.mu.Unlock()
		if session == nil {
			continue
		}

		var packet rtp.Packet
		if err := packet.Unmarshal(buffer[:n]); err != nil {
			log.Printf("rtp unmarshal error: %v", err)
			continue
		}

		if len(packet.Payload) == 0 {
			continue
		}

		opusPacket, err := encodePhonePayload(session.opusEncoder, packet.Payload)
		if err != nil {
			log.Printf("phone to discord encode error: %v", err)
			continue
		}

		select {
		case <-session.done:
		case session.discordVoice.OpusSend <- opusPacket:
		default:
			log.Printf("dropping outbound discord packet because OpusSend is blocked")
		}
	}
}

func encodePhonePayload(encoder *opus.Encoder, ulawPayload []byte) ([]byte, error) {
	pcmBytes := g711.DecodeUlaw(ulawPayload)
	mono := bytesToInt16(pcmBytes)
	stereo48 := upsamplePhoneToDiscord(mono)
	out := make([]byte, 4000)
	n, err := encoder.Encode(stereo48, out)
	if err != nil {
		return nil, err
	}
	return append([]byte(nil), out[:n]...), nil
}

func (a *app) forwardDiscordToPhone(session *callSession) {
	for {
		select {
		case <-session.done:
			return
		case packet, ok := <-session.discordVoice.OpusRecv:
			if !ok || packet == nil || len(packet.Opus) == 0 {
				return
			}

			decoded := make([]int16, discordFrameSize*discordChannels)
			n, err := session.opusDecoder.Decode(packet.Opus, decoded)
			if err != nil {
				log.Printf("discord to phone decode error: %v", err)
				continue
			}

			mono8k := downsampleDiscordToPhone(decoded[:n*discordChannels])
			ulawPayload := g711.EncodeUlaw(int16ToBytes(mono8k))
			if err := a.writeRTP(session, ulawPayload); err != nil {
				log.Printf("rtp write error: %v", err)
			}
		}
	}
}

func (a *app) writeRTP(session *callSession, payload []byte) error {
	packet := &rtp.Packet{
		Header: rtp.Header{
			Version:        2,
			PayloadType:    rtpPayloadTypePCMU,
			SequenceNumber: session.rtpSequence,
			Timestamp:      session.rtpTimestamp,
			SSRC:           session.rtpSSRC,
		},
		Payload: payload,
	}

	raw, err := packet.Marshal()
	if err != nil {
		return err
	}

	session.rtpSequence++
	session.rtpTimestamp += 160

	_, err = a.mediaConn.WriteToUDP(raw, session.asteriskRTPAddr)
	return err
}

func (a *app) createBridge(bridgeID string) error {
	_, err := a.doARIRequest(http.MethodPost, "/bridges/"+bridgeID, map[string]string{
		"type": "mixing",
		"name": bridgeID,
	}, nil)
	return err
}

func (a *app) addChannelToBridge(bridgeID, channelID string) error {
	_, err := a.doARIRequest(http.MethodPost, "/bridges/"+bridgeID+"/addChannel", map[string]string{
		"channel": channelID,
	}, nil)
	return err
}

func (a *app) createExternalMedia() (string, error) {
	body, err := a.doARIRequest(http.MethodPost, "/channels/externalMedia", map[string]string{
		"app":             a.cfg.ariApp,
		"external_host":   a.cfg.mediaAdvertiseHost,
		"format":          "ulaw",
		"transport":       "udp",
		"connection_type": "client",
		"direction":       "both",
	}, nil)
	if err != nil {
		return "", err
	}

	var channel ariChannel
	if err := json.Unmarshal(body, &channel); err != nil {
		return "", fmt.Errorf("decode external media channel: %w", err)
	}
	if channel.ID == "" {
		return "", fmt.Errorf("ari external media response missing channel id")
	}

	return channel.ID, nil
}

func (a *app) lookupExternalMediaAddr(channelID string) (*net.UDPAddr, error) {
	var ip, port string
	var err error

	for i := 0; i < 20; i++ {
		ip, err = a.getChannelVar(channelID, "UNICASTRTP_LOCAL_ADDRESS")
		if err == nil && ip != "" {
			port, err = a.getChannelVar(channelID, "UNICASTRTP_LOCAL_PORT")
			if err == nil && port != "" {
				break
			}
		}
		time.Sleep(150 * time.Millisecond)
	}

	if ip == "" || port == "" {
		return nil, fmt.Errorf("external media local address not available")
	}

	p, err := strconv.Atoi(port)
	if err != nil {
		return nil, fmt.Errorf("parse external media port: %w", err)
	}

	return &net.UDPAddr{IP: net.ParseIP(ip), Port: p}, nil
}

func (a *app) getChannelVar(channelID, variable string) (string, error) {
	body, err := a.doARIRequest(http.MethodGet, "/channels/"+channelID+"/variable", map[string]string{
		"variable": variable,
	}, nil)
	if err != nil {
		return "", err
	}

	var response ariVarResponse
	if err := json.Unmarshal(body, &response); err != nil {
		return "", fmt.Errorf("decode channel var %s: %w", variable, err)
	}

	return response.Value, nil
}

func (a *app) deleteBridge(bridgeID string) error {
	_, err := a.doARIRequest(http.MethodDelete, "/bridges/"+bridgeID, nil, nil)
	return err
}

func (a *app) hangupChannel(channelID string) error {
	_, err := a.doARIRequest(http.MethodDelete, "/channels/"+channelID, nil, nil)
	return err
}

func (a *app) doARIRequest(method, path string, query map[string]string, body io.Reader) ([]byte, error) {
	u, err := url.Parse(a.cfg.ariBaseURL)
	if err != nil {
		return nil, err
	}
	u.Path = strings.TrimRight(u.Path, "/") + path

	values := u.Query()
	for key, value := range query {
		values.Set(key, value)
	}
	u.RawQuery = values.Encode()

	req, err := http.NewRequest(method, u.String(), body)
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth(a.cfg.ariUsername, a.cfg.ariPassword)

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("ari %s %s failed: %s %s", method, path, resp.Status, strings.TrimSpace(string(data)))
	}

	return data, nil
}

func (a *app) sendNotification(message string) {
	if a.cfg.discordTextID == "" {
		return
	}

	if _, err := a.discord.ChannelMessageSend(a.cfg.discordTextID, message); err != nil {
		log.Printf("send discord notification failed: %v", err)
	}
}

func upsamplePhoneToDiscord(mono []int16) []int16 {
	if len(mono) == 0 {
		return nil
	}

	out := make([]int16, len(mono)*6*2)
	for i := 0; i < len(mono); i++ {
		current := mono[i]
		next := current
		if i+1 < len(mono) {
			next = mono[i+1]
		}

		for j := 0; j < 6; j++ {
			t := float64(j) / 6.0
			value := int16(float64(current) + (float64(next-current) * t))
			idx := (i*6 + j) * 2
			out[idx] = value
			out[idx+1] = value
		}
	}

	return out
}

func downsampleDiscordToPhone(stereo []int16) []int16 {
	if len(stereo) < 12 {
		return nil
	}

	frames := len(stereo) / 2
	out := make([]int16, 0, frames/6)
	for i := 0; i+5 < frames; i += 6 {
		left := int(stereo[i*2])
		right := int(stereo[i*2+1])
		out = append(out, int16((left+right)/2))
	}

	return out
}

func bytesToInt16(data []byte) []int16 {
	samples := make([]int16, len(data)/2)
	for i := range samples {
		samples[i] = int16(binary.LittleEndian.Uint16(data[i*2:]))
	}
	return samples
}

func int16ToBytes(samples []int16) []byte {
	buffer := bytes.NewBuffer(make([]byte, 0, len(samples)*2))
	for _, sample := range samples {
		_ = binary.Write(buffer, binary.LittleEndian, sample)
	}
	return buffer.Bytes()
}
