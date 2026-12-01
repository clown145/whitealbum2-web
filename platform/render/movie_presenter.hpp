#pragma once
#include "../../engine/movie_reader.hpp"
#include <array>
#include <cstdint>
#include <memory>
#include <string>
namespace wa2::graphics {
struct MovieView {
    std::uint32_t owner{};
    std::array<int,4> source{},destination{};
    bool visible{true};
    std::string filename;
    bool follows_client{};

    void set_window_position(std::array<int,4> position, std::array<int,2> client = {}) {
        destination=position;
        follows_client=client[0]>0 && client[1]>0 && position==std::array{0,0,client[0],client[1]};
    }
};
class MoviePresenter {
public:
    virtual ~MoviePresenter()=default;
    virtual std::array<int,2> movie_position_client_size(std::uint32_t) const {return {};}
    virtual void movie_frame(const movie::VideoFrame&,const MovieView&)=0;
    virtual void restore_game()=0;
};
}
